import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/voice-tools/connections", () => ({
  resolveEmailConnection: vi.fn()
}));

vi.mock("@/lib/workspace/proxy", () => ({
  workspaceProxyForBusiness: vi.fn()
}));

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: vi.fn()
}));

import { sendFromMailboxConnection, sendFromOwnerMailbox } from "@/lib/email/owner-mailbox";
import { resolveEmailConnection } from "@/lib/voice-tools/connections";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { getWorkspaceOAuthConnectionByNangoIds } from "@/lib/db/workspace-oauth-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ARGS = { toEmail: "lead@example.com", subject: "Hello", bodyText: "Hi there" };

// 120 code points: 14 "Élise 🎉 " segments (8 each) plus "Élise 🎉!" (8).
// 180 UTF-8 bytes, so the RFC 2047 encoding must split into several words.
const LONG_NON_ASCII_NAME = "Élise 🎉 ".repeat(14) + "Élise 🎉!";

beforeEach(() => {
  vi.clearAllMocks();
  // Every send now resolves the stored row for its metadata, so the result
  // can report the address the mail left from.
  vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
    metadata: { provider_account_email: "owner@biz.com" }
  } as never);
});

describe("sendFromOwnerMailbox", () => {
  it("returns email_not_connected when no connection is linked", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue(null);
    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: false,
      detail: "email_not_connected"
    });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("sends base64url RFC2822 via Gmail for google connections", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "gmail-1", threadId: "thread-1" }
    } as never);

    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: true,
      provider: "google",
      messageId: "gmail-1",
      // Gmail reports the conversation the message landed in; the email
      // coworker claims ownership of that thread from this value.
      threadId: "thread-1",
      // From the connection row's metadata: what email_log stores as FROM.
      fromEmail: "owner@biz.com"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[2]).toMatchObject({ endpoint: "/gmail/v1/users/me/messages/send", method: "POST" });
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    expect(raw).not.toMatch(/[+/=]/);
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(decoded).toContain("To: lead@example.com");
    expect(decoded).toContain("Subject: Hello");
    // Outreach is the only caller that stamps a Message-ID. A normal send
    // must stay free of one, or every mailbox send would change shape.
    expect(decoded).not.toContain("Message-ID:");
  });

  it("stamps the outreach RFC Message-ID on the Gmail MIME when asked", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "gmail-1", threadId: "thread-1" }
    } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      outboundMessageId: "<outreach.abc@mail.example>"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
      "utf8"
    );
    expect(decoded).toContain("Message-ID: <outreach.abc@mail.example>");
  });

  it("adds Cc and Bcc header lines to the Gmail MIME when present", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-cc" } } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      ccEmails: ["cc1@example.com", "cc2@example.com"],
      bccEmails: ["bcc@example.com"]
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(decoded).toContain("Cc: cc1@example.com, cc2@example.com");
    expect(decoded).toContain("Bcc: bcc@example.com");
  });

  it("adds ccRecipients/bccRecipients to the Microsoft payload when present", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      ccEmails: ["cc@example.com"],
      bccEmails: ["bcc@example.com"]
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const data = (
      call[2] as {
        data: {
          message: {
            ccRecipients: Array<{ emailAddress: { address: string } }>;
            bccRecipients: Array<{ emailAddress: { address: string } }>;
          };
        };
      }
    ).data;
    expect(data.message.ccRecipients[0].emailAddress.address).toBe("cc@example.com");
    expect(data.message.bccRecipients[0].emailAddress.address).toBe("bcc@example.com");
  });

  it("returns a null messageId when Gmail omits the id", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "gmail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: true,
      provider: "google",
      messageId: null,
      threadId: null,
      fromEmail: "owner@biz.com"
    });
  });

  it("returns email_not_connected when the google proxy can't verify the link", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: false,
      detail: "email_not_connected"
    });
  });

  it("sends via Microsoft Graph sendMail for outlook connections", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: true,
      provider: "microsoft",
      messageId: null,
      // Graph's sendMail returns no body, so there is no conversation id to
      // claim: Microsoft mailboxes send fine but cannot seed thread ownership.
      threadId: null,
      fromEmail: "owner@biz.com"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[2]).toMatchObject({ endpoint: "/v1.0/me/sendMail", method: "POST" });
    const data = (call[2] as { data: { message: { toRecipients: Array<{ emailAddress: { address: string } }> }; saveToSentItems: boolean } }).data;
    expect(data.message.toRecipients[0].emailAddress.address).toBe("lead@example.com");
    expect(data.saveToSentItems).toBe(true);
  });

  it("returns email_not_connected when the microsoft proxy can't verify the link", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    await expect(sendFromOwnerMailbox(BIZ, ARGS)).resolves.toEqual({
      ok: false,
      detail: "email_not_connected"
    });
  });

  it("propagates provider errors to the caller (adapters map them to email_send_failed)", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("gmail 500"));
    await expect(sendFromOwnerMailbox(BIZ, ARGS)).rejects.toThrow("gmail 500");
  });
});

describe("sender display name and reply-to", () => {
  function decodeGmailRaw(): string {
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    return Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  }

  it("Gmail: names the sender in From and answers to the page reply-to, keeping the mailbox as sender", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "gmail-1", threadId: "thread-1" }
    } as never);

    const out = await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    expect(out).toMatchObject({ ok: true, fromEmail: "owner@biz.com" });
    const mime = decodeGmailRaw();
    expect(mime).toContain('From: "Samantha from Fillrate" <owner@biz.com>');
    expect(mime).toContain("Reply-To: hello@fillrate.media");
  });

  it("Gmail: a send-as alias with a display name names the sender on the alias", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      sendAs: "team@biz.com",
      fromDisplayName: "Samantha from Fillrate"
    });
    const mime = decodeGmailRaw();
    expect(mime).toContain('From: "Samantha from Fillrate" <team@biz.com>');
    expect(mime).toContain("Reply-To: team@biz.com");
  });

  it("Gmail: a reply-to with no display name keeps the bare mailbox address on From", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, replyTo: "hello@fillrate.media" });
    const mime = decodeGmailRaw();
    expect(mime).toContain("From: owner@biz.com");
    expect(mime).toContain("Reply-To: hello@fillrate.media");
  });

  it("Gmail: a display name alone with no stored account address writes no sender headers", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({ metadata: {} } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: "Samantha from Fillrate" });
    const mime = decodeGmailRaw();
    expect(mime).not.toMatch(/^From:/m);
    expect(mime).not.toMatch(/^Reply-To:/m);
  });

  it("Gmail: a display name with no reply-to still answers to the mailbox", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: "Samantha from Fillrate" });
    const mime = decodeGmailRaw();
    expect(mime).toContain('From: "Samantha from Fillrate" <owner@biz.com>');
    expect(mime).toContain("Reply-To: owner@biz.com");
  });

  it("Gmail: a display name with no stored account address still sets the reply-to", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({ metadata: {} } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    const out = await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    expect(out).toMatchObject({ ok: true, fromEmail: null });
    const mime = decodeGmailRaw();
    expect(mime).not.toMatch(/^From:/m);
    expect(mime).toContain("Reply-To: hello@fillrate.media");
  });

  it("Gmail: a blank display name and reply-to change nothing", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: "   ", replyTo: "   " });
    const mime = decodeGmailRaw();
    expect(mime).not.toMatch(/^From:/m);
    expect(mime).not.toMatch(/^Reply-To:/m);
  });

  it("Microsoft: carries the display name on From and the page reply-to on replyTo", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (
      call[2] as {
        data: {
          message: {
            from: { emailAddress: { address: string; name: string } };
            replyTo: Array<{ emailAddress: { address: string } }>;
          };
        };
      }
    ).data.message;
    expect(message.from.emailAddress).toEqual({
      address: "owner@biz.com",
      name: "Samantha from Fillrate"
    });
    expect(message.replyTo).toEqual([{ emailAddress: { address: "hello@fillrate.media" } }]);
  });

  it("Microsoft: a send-as alias with no reply-to still answers to the alias", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, sendAs: "team@biz.com" });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (
      call[2] as {
        data: {
          message: {
            from: { emailAddress: { address: string } };
            replyTo: Array<{ emailAddress: { address: string } }>;
          };
        };
      }
    ).data.message;
    expect(message.from.emailAddress).toEqual({ address: "team@biz.com" });
    expect(message.replyTo).toEqual([{ emailAddress: { address: "team@biz.com" } }]);
  });

  it("Microsoft: a display name alone names the sender and sets no reply-to", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: "Samantha from Fillrate" });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (call[2] as { data: { message: Record<string, unknown> } }).data.message;
    expect(message.from).toEqual({
      emailAddress: { address: "owner@biz.com", name: "Samantha from Fillrate" }
    });
    expect(message).not.toHaveProperty("replyTo");
  });

  it("Microsoft: a display name with no stored account address sets only the reply-to", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({ metadata: {} } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (call[2] as { data: { message: Record<string, unknown> } }).data.message;
    expect(message).not.toHaveProperty("from");
    expect(message.replyTo).toEqual([{ emailAddress: { address: "hello@fillrate.media" } }]);
  });

  it("Gmail: a display name with quotes, commas and angle brackets is quoted, not stripped", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: 'The "Best" Team, LLC <HQ>'
    });
    const mime = decodeGmailRaw();
    expect(mime).toContain('From: "The \\"Best\\" Team, LLC <HQ>" <owner@biz.com>');
  });

  it("Gmail: a display name with a line break is flattened to one line", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha\r\nBcc: evil@x.com"
    });
    const mime = decodeGmailRaw();
    expect(mime).toContain('From: "SamanthaBcc: evil@x.com" <owner@biz.com>');
    expect(mime).not.toMatch(/^Bcc: evil/m);
  });

  it("Gmail: a non-ASCII display name rides as an RFC 2047 encoded word", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: "José from Fillrate" });
    const mime = decodeGmailRaw();
    const match = mime.match(/^From: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?= <owner@biz.com>$/m);
    expect(match).not.toBeNull();
    expect(Buffer.from(match?.[1] ?? "", "base64").toString("utf8")).toBe("José from Fillrate");
  });

  it("Gmail: a long non-ASCII display name splits into encoded words of at most 75 characters", async () => {
    expect([...LONG_NON_ASCII_NAME].length).toBe(120);
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: LONG_NON_ASCII_NAME });
    const mime = decodeGmailRaw();
    const fromLine = mime.split("\r\n").find((line) => line.startsWith("From: ")) ?? "";
    const words = [...fromLine.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)].map((m) => m[1]);
    expect(words.length).toBeGreaterThan(1);
    for (const word of words) {
      expect(`=?UTF-8?B?${word}?=`.length).toBeLessThanOrEqual(75);
    }
    const decoded = Buffer.concat(words.map((w) => Buffer.from(w, "base64"))).toString("utf8");
    expect(decoded).toBe(LONG_NON_ASCII_NAME);
    expect(fromLine).toContain(
      words.map((w) => `=?UTF-8?B?${w}?=`).join(" ")
    );
  });

  it("Gmail: a stored account address that is a display name writes no From line", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    // connectionEmail falls back to display names; a display name is not
    // an address, so it must never reach the From line.
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_display_name: "Real Owner" }
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-1" } } as never);

    const out = await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    expect(out).toMatchObject({ ok: true, fromEmail: null });
    const mime = decodeGmailRaw();
    expect(mime).not.toMatch(/^From:/m);
    expect(mime).toContain("Reply-To: hello@fillrate.media");
  });

  it("Microsoft: a display name with quotes, commas and angle brackets passes through intact", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: 'The "Best" Team, LLC <HQ>'
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (call[2] as { data: { message: Record<string, unknown> } }).data.message;
    expect(message.from).toEqual({
      emailAddress: { address: "owner@biz.com", name: 'The "Best" Team, LLC <HQ>' }
    });
  });

  it("Microsoft: a long non-ASCII display name passes through intact in the Graph payload", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, { ...ARGS, fromDisplayName: LONG_NON_ASCII_NAME });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (call[2] as { data: { message: Record<string, unknown> } }).data.message;
    expect(message.from).toEqual({
      emailAddress: { address: "owner@biz.com", name: LONG_NON_ASCII_NAME }
    });
  });

  it("Microsoft: a stored account address that is a display name sets no From", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_display_name: "Real Owner" }
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    await sendFromOwnerMailbox(BIZ, {
      ...ARGS,
      fromDisplayName: "Samantha from Fillrate",
      replyTo: "hello@fillrate.media"
    });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const message = (call[2] as { data: { message: Record<string, unknown> } }).data.message;
    expect(message).not.toHaveProperty("from");
    expect(message.replyTo).toEqual([{ emailAddress: { address: "hello@fillrate.media" } }]);
  });
});

describe("sendFromMailboxConnection", () => {
  it("sends through an explicitly chosen connection (no implicit resolution)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-2" } } as never);
    await expect(
      sendFromMailboxConnection(
        BIZ,
        { provider: "google", providerConfigKey: "gmail", connectionId: "cx-picked" },
        ARGS
      )
    ).resolves.toEqual({
      ok: true,
      provider: "google",
      messageId: "gmail-2",
      threadId: null,
      fromEmail: "owner@biz.com"
    });
    expect(resolveEmailConnection).not.toHaveBeenCalled();
    // The metadata lookup is scoped to the business + exact Nango ids, so it
    // can only ever describe the mailbox that actually sent.
    expect(getWorkspaceOAuthConnectionByNangoIds).toHaveBeenCalledWith(BIZ, "gmail", "cx-picked");
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[1]).toMatchObject({ providerConfigKey: "gmail", connectionId: "cx-picked" });
  });

  it("returns email_not_connected without a provider call when the row is gone", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue(null);
    await expect(
      sendFromMailboxConnection(
        BIZ,
        { provider: "google", providerConfigKey: "gmail", connectionId: "cx-stale" },
        ARGS
      )
    ).resolves.toEqual({ ok: false, detail: "email_not_connected" });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("still sends, with a null fromEmail, when the metadata has no address", async () => {
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: {}
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-3" } } as never);
    await expect(
      sendFromMailboxConnection(
        BIZ,
        { provider: "google", providerConfigKey: "gmail", connectionId: "cx-legacy" },
        ARGS
      )
    ).resolves.toEqual({
      ok: true,
      provider: "google",
      messageId: "gmail-3",
      threadId: null,
      fromEmail: null
    });
  });
});

describe("send-as override", () => {
  /**
   * The raw MIME carried no From header, so Gmail stamped the account's
   * default identity on every send. A mailbox that signs in as one account
   * and corresponds from a verified alias on its own domain needs the alias
   * on the wire, as From (what the recipient sees) and Reply-To (where their
   * answer goes). Unset, the encoder must stay byte-for-byte what it was.
   */
  const GOOGLE = { provider: "google" as const, providerConfigKey: "gmail", connectionId: "cx" };
  const MICROSOFT = {
    provider: "microsoft" as const,
    providerConfigKey: "outlook",
    connectionId: "cx"
  };

  function decodeRaw(): string {
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    return Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  }

  it("Gmail: puts the alias in From and Reply-To, and reports it as the sending address", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "g-1", threadId: "t-1" }
    } as never);
    const out = await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      sendAs: "team@biz.com"
    });
    const mime = decodeRaw();
    const headers = mime.split("\r\n\r\n")[0].split("\r\n");
    // The bare address, not "Name <address>": Gmail applies the alias's own
    // configured display name, so the owner's Gmail settings stay in charge
    // of what the name reads.
    expect(headers).toContain("From: team@biz.com");
    expect(headers).toContain("Reply-To: team@biz.com");
    expect(headers).toContain("To: lead@example.com");
    expect(headers).toContain("Subject: Hello");
    // email_log records what was on the wire, which is the alias, not the
    // account the connection metadata names. This closes the account-vs-alias
    // gap that made every outreach row say the personal address.
    expect(out).toMatchObject({ ok: true, fromEmail: "team@biz.com" });
  });

  it("Gmail: no override means no From or Reply-To header, exactly as before", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-1" } } as never);
    await sendFromMailboxConnection(BIZ, GOOGLE, ARGS);
    const mime = decodeRaw();
    expect(mime).not.toMatch(/^From:/m);
    expect(mime).not.toMatch(/^Reply-To:/m);
    // The header block still opens on To, so an unchanged caller's MIME is
    // unchanged.
    expect(mime.startsWith("To: lead@example.com\r\n")).toBe(true);
  });

  it("treats a blank or whitespace override as unset", async () => {
    for (const sendAs of ["", "   ", null, undefined]) {
      vi.clearAllMocks();
      vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
        metadata: { provider_account_email: "owner@biz.com" }
      } as never);
      vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-1" } } as never);
      const out = await sendFromMailboxConnection(BIZ, GOOGLE, { ...ARGS, sendAs });
      expect(decodeRaw()).not.toMatch(/^From:/m);
      // Falls through to the connection's own address, as it always did.
      expect(out).toMatchObject({ ok: true, fromEmail: "owner@biz.com" });
    }
  });

  it("Gmail: trims the override before it reaches a header", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-1" } } as never);
    const out = await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      sendAs: "  team@biz.com  "
    });
    expect(decodeRaw()).toContain("From: team@biz.com\r\n");
    expect(out).toMatchObject({ ok: true, fromEmail: "team@biz.com" });
  });

  it("Gmail: the alias headers sit alongside Cc, threading, and HTML, none displaced", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "g-1", threadId: "t-9" }
    } as never);
    await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      sendAs: "team@biz.com",
      ccEmails: ["cc@example.com"],
      bodyHtml: "<p>Hi there</p>",
      thread: { threadId: "t-9", inReplyToMessageRef: "<m@x>" }
    });
    const mime = decodeRaw();
    expect(mime).toContain("From: team@biz.com\r\n");
    expect(mime).toContain("Cc: cc@example.com\r\n");
    expect(mime).toContain("In-Reply-To: <m@x>\r\n");
    expect(mime).toContain("Content-Type: multipart/alternative;");
  });

  it("Gmail: the override wins over the connection address, and a legacy row still reports it", async () => {
    // A connection with no address in its metadata used to yield null; with an
    // override the wire From is known regardless, so that is what is reported.
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({ metadata: {} } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-1" } } as never);
    const out = await sendFromMailboxConnection(BIZ, GOOGLE, { ...ARGS, sendAs: "team@biz.com" });
    expect(out).toMatchObject({ ok: true, fromEmail: "team@biz.com" });
  });

  it("Graph: a fresh send carries from and replyTo; without the override neither key exists", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const out = await sendFromMailboxConnection(BIZ, MICROSOFT, { ...ARGS, sendAs: "team@biz.com" });
    const message = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message: Record<string, unknown> };
    }).data.message;
    expect(message.from).toEqual({ emailAddress: { address: "team@biz.com" } });
    expect(message.replyTo).toEqual([{ emailAddress: { address: "team@biz.com" } }]);
    expect(out).toMatchObject({ ok: true, provider: "microsoft", fromEmail: "team@biz.com" });

    vi.clearAllMocks();
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_email: "owner@biz.com" }
    } as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, ARGS);
    const plain = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message: Record<string, unknown> };
    }).data.message;
    // Absent, not null or undefined-valued: the payload is what it was before
    // the option existed.
    expect(plain).not.toHaveProperty("from");
    expect(plain).not.toHaveProperty("replyTo");
  });

  it("Graph: a threaded reply carries the override on its message override too", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      sendAs: "team@biz.com",
      thread: { providerMessageId: "gid", threadId: "conv" }
    });
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message?: Record<string, unknown> };
    }).data;
    expect(data.message).toMatchObject({
      from: { emailAddress: { address: "team@biz.com" } },
      replyTo: [{ emailAddress: { address: "team@biz.com" } }]
    });
  });
});

describe("threaded replies", () => {
  const GOOGLE = { provider: "google" as const, providerConfigKey: "gmail", connectionId: "cx" };
  const MICROSOFT = {
    provider: "microsoft" as const,
    providerConfigKey: "outlook",
    connectionId: "cx"
  };

  function decodeRaw(): string {
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    const raw = (call[2] as { data: { raw: string } }).data.raw;
    return Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  }

  it("Gmail: sets In-Reply-To/References AND the threadId (headers alone can split)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "g-1", threadId: "thread-9" }
    } as never);
    const out = await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      thread: {
        threadId: "thread-9",
        inReplyToMessageRef: "  <beth-1@mail>  ",
        providerMessageId: "m-1"
      }
    });
    expect(out).toMatchObject({ ok: true, threadId: "thread-9" });
    const decoded = decodeRaw();
    expect(decoded).toContain("In-Reply-To: <beth-1@mail>");
    expect(decoded).toContain("References: <beth-1@mail>");
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { data: { threadId: string } })
      .data;
    expect(data.threadId).toBe("thread-9");
  });

  it("Gmail: omits the headers and threadId when there is nothing to reply to", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "g-1" } } as never);
    await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      thread: { threadId: "   ", inReplyToMessageRef: "  " }
    });
    expect(decodeRaw()).not.toContain("In-Reply-To");
    expect(
      (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { data: Record<string, unknown> }).data
    ).not.toHaveProperty("threadId");
  });

  it("Graph: replies through the message's own reply action, carrying cc", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const out = await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      ccEmails: ["redacted14@example.com"],
      thread: { providerMessageId: "graph id/1", threadId: "conv-1" }
    });
    expect(out).toMatchObject({ ok: true, provider: "microsoft" });
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    // The id is path-encoded: Graph ids contain / and + characters.
    expect((call[2] as { endpoint: string }).endpoint).toBe(
      `/v1.0/me/messages/${encodeURIComponent("graph id/1")}/reply`
    );
    const data = (call[2] as { data: Record<string, unknown> }).data;
    expect(data.comment).toBe(ARGS.bodyText);
    expect(data.message).toMatchObject({
      ccRecipients: [{ emailAddress: { address: "redacted14@example.com" } }]
    });
  });

  it("Gmail: sends multipart when an HTML alternative is supplied", async () => {
    /**
     * The branded signature is a table with a logo, which cannot survive as
     * plain text. multipart/alternative carries both forms of the SAME
     * message, text part first so a client that takes the first part it
     * understands still gets prose rather than markup.
     */
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "m", threadId: "t" } } as never);
    await sendFromMailboxConnection(BIZ, GOOGLE, {
      ...ARGS,
      bodyText: "Hello there.",
      bodyHtml: "<p>Hello there.</p>"
    });
    const raw = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { data: { raw: string } }).data.raw;
    const mime = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(mime).toContain("Content-Type: multipart/alternative;");
    // Text BEFORE html, which is what makes the fallback work.
    expect(mime.indexOf("text/plain")).toBeLessThan(mime.indexOf("text/html"));
    expect(mime).toContain("Hello there.");
    expect(mime).toContain("<p>Hello there.</p>");
    // Closed properly, or the last part is dropped by strict clients.
    expect(mime.trimEnd().endsWith("--")).toBe(true);
  });

  it("Gmail: stays a plain single-part message when there is no HTML", async () => {
    // Every existing caller sends text only and must be untouched.
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "m", threadId: "t" } } as never);
    await sendFromMailboxConnection(BIZ, GOOGLE, { ...ARGS, bodyText: "Just text." });
    const raw = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { data: { raw: string } }).data.raw;
    const mime = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(mime).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(mime).not.toContain("multipart/alternative");
  });

  it("Graph: an HTML reply rides message.body, not the escaped comment", async () => {
    /**
     * `comment` is plain text and Graph escapes it, so signature markup passed
     * there arrives as literal angle brackets. It has to go on message.body,
     * and comment must then be empty or Graph renders both.
     */
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      bodyHtml: "<p>Hi</p>",
      thread: { providerMessageId: "gid", threadId: "conv" }
    });
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { comment: string; message?: { body?: { contentType: string; content: string } } };
    }).data;
    expect(data.message?.body).toEqual({ contentType: "HTML", content: "<p>Hi</p>" });
    expect(data.comment).toBe("");
  });

  it("Graph: a fresh send switches its body to HTML too", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, { ...ARGS, bodyHtml: "<p>Hi</p>" });
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message: { body: { contentType: string; content: string } } };
    }).data;
    expect(data.message.body).toEqual({ contentType: "HTML", content: "<p>Hi</p>" });
  });

  it("Graph: a reply restates the whole To line, or the extra recipients vanish", async () => {
    /**
     * /reply addresses the original sender by itself, so anyone else has to be
     * restated or Graph silently drops them. Without this a Microsoft tenant
     * would mirror To correctly on Gmail and lose it here, and the failure is
     * invisible: the reply lands, just short of one recipient.
     */
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      additionalToEmails: ["prospect@example.com"],
      thread: { providerMessageId: "gid", threadId: "conv-2" }
    });
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message?: { toRecipients?: { emailAddress: { address: string } }[] } };
    }).data;
    // The primary recipient is restated alongside, or naming toRecipients at
    // all would REPLACE the sender rather than add to them.
    expect(data.message?.toRecipients).toEqual([
      { emailAddress: { address: ARGS.toEmail } },
      { emailAddress: { address: "prospect@example.com" } }
    ]);
  });

  it("Graph: carries both slots at once without losing either", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      additionalToEmails: ["prospect@example.com"],
      ccEmails: ["assistant@example.com"],
      thread: { providerMessageId: "gid2", threadId: "conv-3" }
    });
    const data = (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as {
      data: { message?: Record<string, unknown> };
    }).data;
    expect(data.message).toMatchObject({
      ccRecipients: [{ emailAddress: { address: "assistant@example.com" } }],
      toRecipients: [
        { emailAddress: { address: ARGS.toEmail } },
        { emailAddress: { address: "prospect@example.com" } }
      ]
    });
  });

  it("Graph: a cc-less reply carries no message override, and a dead link reports honestly", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      thread: { providerMessageId: "m-1" }
    });
    expect(
      (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { data: Record<string, unknown> }).data
    ).not.toHaveProperty("message");

    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null);
    await expect(
      sendFromMailboxConnection(BIZ, MICROSOFT, {
        ...ARGS,
        thread: { providerMessageId: "m-1" }
      })
    ).resolves.toEqual({ ok: false, detail: "email_not_connected" });
  });

  it("Graph: falls back to a fresh sendMail when there is no message to reply to", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    await sendFromMailboxConnection(BIZ, MICROSOFT, {
      ...ARGS,
      thread: { threadId: "conv-1", providerMessageId: "  " }
    });
    expect(
      (vi.mocked(workspaceProxyForBusiness).mock.calls[0][2] as { endpoint: string }).endpoint
    ).toBe("/v1.0/me/sendMail");
  });
});
