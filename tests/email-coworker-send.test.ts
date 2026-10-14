/**
 * Coworker email sender choice: optional fromAccount, validated against the
 * business's active mail-capable connections, default unchanged when omitted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn()
}));
vi.mock("@/lib/email/owner-mailbox", () => ({
  sendFromOwnerMailbox: vi.fn(),
  sendFromMailboxConnection: vi.fn()
}));

import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import {
  sendFromMailboxConnection,
  sendFromOwnerMailbox
} from "@/lib/email/owner-mailbox";
import {
  coworkerMailboxInstruction,
  describeCoworkerSendEmail,
  formatConnectedMailboxes,
  listCoworkerMailSenders,
  mailboxEmailFromMetadata,
  mailSendersFromRows,
  sendCoworkerEmail,
  uniqueMailboxEmails
} from "@/lib/email/coworker-send";

const BIZ = "11111111-1111-4111-8111-111111111111";

function row(
  key: string,
  connectionId: string,
  email: string | null,
  over: { is_active?: boolean; oauth_scope?: string | null; transport?: "nango" | "direct" } = {}
) {
  return {
    provider_config_key: key,
    connection_id: connectionId,
    metadata: email ? { provider_account_email: email } : {},
    is_active: over.is_active ?? true,
    needs_reauth: false,
    oauth_scope: over.oauth_scope ?? null,
    transport: over.transport ?? "direct"
  };
}

const mail = { toEmail: "lead@example.com", subject: "Hi", bodyText: "Hello" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("mailbox address helpers", () => {
  it("keeps a real email and drops display names and blanks", () => {
    expect(mailboxEmailFromMetadata({ provider_account_email: " Quinn@Gmail.com " })).toBe(
      "quinn@gmail.com"
    );
    expect(mailboxEmailFromMetadata({ provider_account_display_name: "Quinn" })).toBeNull();
    expect(mailboxEmailFromMetadata(null)).toBeNull();
    expect(mailboxEmailFromMetadata({})).toBeNull();
  });

  it("de-duplicates and drops non-emails, first wins", () => {
    expect(uniqueMailboxEmails([" A@b.co ", "a@b.co", "not-an-email", "c@d.co"])).toEqual([
      "a@b.co",
      "c@d.co"
    ]);
    expect(uniqueMailboxEmails([])).toEqual([]);
  });

  it("builds one sender per email and skips rows with no address", () => {
    const senders = mailSendersFromRows([
      { provider_config_key: "google", connection_id: "g1", metadata: { provider_account_email: "A@b.co" } },
      { provider_config_key: "google", connection_id: "g2", metadata: { provider_account_email: "a@b.co" } },
      { provider_config_key: "outlook", connection_id: "o1", metadata: {} },
      { provider_config_key: "outlook", connection_id: "o2", metadata: { provider_account_email: "c@d.co" } }
    ]);
    expect(senders).toEqual([
      { email: "a@b.co", provider: "google", providerConfigKey: "google", connectionId: "g1" },
      { email: "c@d.co", provider: "microsoft", providerConfigKey: "outlook", connectionId: "o2" }
    ]);
  });
});

describe("tool description and integrations label", () => {
  it("forbids the only-one claim when no address or several addresses are known", () => {
    expect(describeCoworkerSendEmail([])).toContain("Never say there is only one connected mailbox");
    expect(describeCoworkerSendEmail([])).not.toContain("@");
    const many = describeCoworkerSendEmail([
      "brett@t3body.com",
      "bafitnessmarketing@gmail.com",
      "brett.douglas.fitness@gmail.com"
    ]);
    expect(many).toContain("brett@t3body.com");
    expect(many).toContain("bafitnessmarketing@gmail.com");
    expect(many).toContain("brett.douglas.fitness@gmail.com");
    expect(many).toContain("Never say that only one mailbox is connected");
    expect(many).toContain("Omit it to use the default mailbox");
    expect(describeCoworkerSendEmail(["Only@One.co"])).toContain("connected mailbox only@one.co");
    expect(describeCoworkerSendEmail(["Only@One.co"])).not.toContain("only one mailbox is connected");
  });

  it("labels none, one, and several mailboxes for the integrations line", () => {
    expect(formatConnectedMailboxes([])).toBe("not connected");
    expect(formatConnectedMailboxes(["A@b.co"])).toBe("connected: a@b.co");
    expect(formatConnectedMailboxes(["a@b.co", "c@d.co"])).toContain("a@b.co, c@d.co");
    expect(formatConnectedMailboxes(["a@b.co", "c@d.co"])).toContain("never say only one");
  });

  it("writes the SMS instruction only when at least one mailbox is named", () => {
    expect(coworkerMailboxInstruction([])).toBeNull();
    expect(coworkerMailboxInstruction(["A@b.co"])).toContain("CONNECTED MAILBOXES: a@b.co");
    const many = coworkerMailboxInstruction(["a@b.co", "c@d.co"]);
    expect(many).toContain("a@b.co, c@d.co");
    expect(many).toContain("Never say that only one mailbox is connected");
    expect(many).toContain("fromAccount");
  });
});

describe("listCoworkerMailSenders", () => {
  it("returns only mail-capable connections, in preferred-key order", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row("outlook", "o1", "brett.douglas.fitness@gmail.com"),
      row("google", "g-cal", "brett@t3body.com", {
        oauth_scope: "https://www.googleapis.com/auth/calendar.events"
      }),
      row("google-mail", "gm-off", "old@example.com", { is_active: false }),
      row("google", "g-quinn", "BAFitnessMarketing@gmail.com", {
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      }),
      row("google", "g-brett", "brett@t3body.com", {
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      })
    ] as never);
    const senders = await listCoworkerMailSenders(BIZ);
    expect(senders.map((s) => s.email)).toEqual([
      "bafitnessmarketing@gmail.com",
      "brett@t3body.com",
      "brett.douglas.fitness@gmail.com"
    ]);
    expect(senders[0].connectionId).toBe("g-quinn");
  });
});

describe("sendCoworkerEmail", () => {
  it("keeps the default mailbox when fromAccount is omitted or blank", async () => {
    vi.mocked(sendFromOwnerMailbox).mockResolvedValue({
      ok: true,
      provider: "google",
      messageId: "m",
      threadId: null,
      fromEmail: "default@example.com"
    });
    await sendCoworkerEmail(BIZ, mail);
    await sendCoworkerEmail(BIZ, { ...mail, fromAccount: "   " });
    await sendCoworkerEmail(BIZ, { ...mail, fromAccount: null });
    expect(sendFromOwnerMailbox).toHaveBeenCalledTimes(3);
    expect(sendFromMailboxConnection).not.toHaveBeenCalled();
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
  });

  it("sends from the named mailbox when it is an active mail connection", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row("google", "g-quinn", "bafitnessmarketing@gmail.com", {
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      })
    ] as never);
    vi.mocked(sendFromMailboxConnection).mockResolvedValue({
      ok: true,
      provider: "google",
      messageId: "m",
      threadId: "t",
      fromEmail: "bafitnessmarketing@gmail.com"
    });
    const result = await sendCoworkerEmail(BIZ, {
      ...mail,
      fromAccount: "BAFitnessMarketing@gmail.com"
    });
    expect(result.ok).toBe(true);
    expect(sendFromOwnerMailbox).not.toHaveBeenCalled();
    expect(sendFromMailboxConnection).toHaveBeenCalledWith(
      BIZ,
      {
        provider: "google",
        providerConfigKey: "google",
        connectionId: "g-quinn"
      },
      expect.objectContaining({ fromAccount: "BAFitnessMarketing@gmail.com" })
    );
  });

  it("refuses an unknown fromAccount and names the mailboxes that are connected", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      row("google", "g1", "brett@t3body.com", {
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      }),
      row("google", "g2", "bafitnessmarketing@gmail.com", {
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      })
    ] as never);
    const refused = await sendCoworkerEmail(BIZ, { ...mail, fromAccount: "nobody@example.com" });
    expect(refused).toEqual({
      ok: false,
      detail: "unknown_from_account:brett@t3body.com, bafitnessmarketing@gmail.com"
    });
    expect(sendFromMailboxConnection).not.toHaveBeenCalled();
    expect(sendFromOwnerMailbox).not.toHaveBeenCalled();

    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([] as never);
    const none = await sendCoworkerEmail(BIZ, { ...mail, fromAccount: "nobody@example.com" });
    expect(none).toEqual({ ok: false, detail: "unknown_from_account:none" });
  });
});
