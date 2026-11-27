import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/workspace/proxy", () => ({ workspaceProxyForBusiness: vi.fn() }));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnection: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  isEmailProviderConfigKey: (key: string) => ["google-mail", "gmail", "outlook"].includes(key),
  providerFromKey: (key: string) => (key === "outlook" ? "microsoft" : "google")
}));

import { pickBestMatch, findMatchingInboundEmail } from "@/lib/ai-flows/email-fetch";
import type { InboundEmailMessage } from "@/lib/ai-flows/trigger-eval";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { getWorkspaceOAuthConnection } from "@/lib/db/workspace-oauth-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = "33333333-3333-4333-8333-333333333333";
const DB = { tag: "db" } as never;

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

function msg(p: Partial<InboundEmailMessage> & { id: string }): InboundEmailMessage {
  return { fromEmail: "", subject: "", bodyText: "", ...p };
}

beforeEach(() => {
  vi.mocked(getWorkspaceOAuthConnection).mockReset();
  vi.mocked(workspaceProxyForBusiness).mockReset();
  vi.mocked(createSupabaseServiceClient).mockReset();
});

describe("pickBestMatch", () => {
  it("returns the most recent message that passes both filters", () => {
    const messages = [
      msg({
        id: "old",
        fromEmail: "platform-support@homelight.com",
        bodyText: "Client Details for Javier",
        receivedAt: "2026-06-26T10:00:00Z"
      }),
      msg({
        id: "new",
        fromEmail: "platform-support@homelight.com",
        bodyText: "Client Details for Javier",
        receivedAt: "2026-06-26T11:00:00Z"
      })
    ];
    expect(pickBestMatch(messages, "homelight.com", ["javier"])?.id).toBe("new");
  });

  it("requires ALL body terms (disambiguates same-first-name leads by city)", () => {
    const messages = [
      msg({ id: "mesa", bodyText: "Javier in Mesa, AZ", receivedAt: "2026-06-26T11:00:00Z" }),
      msg({ id: "tucson", bodyText: "Javier in Tucson, AZ", receivedAt: "2026-06-26T11:30:00Z" })
    ];
    // Even though the Tucson email is newer, only the Mesa one has BOTH terms.
    expect(pickBestMatch(messages, "", ["Javier", "Mesa"])?.id).toBe("mesa");
  });

  it("filters by sender (case-insensitive substring)", () => {
    const messages = [
      msg({ id: "a", fromEmail: "noreply@zillow.com", bodyText: "Javier" }),
      msg({ id: "b", fromEmail: "Platform-Support@HomeLight.com", bodyText: "Javier" })
    ];
    expect(pickBestMatch(messages, "homelight.com", [])?.id).toBe("b");
  });

  it("matches each term against subject OR body and ignores blank terms", () => {
    const messages = [
      msg({ id: "subj", subject: "Re: Javier referral", bodyText: "lives in Mesa" }),
      msg({ id: "none", subject: "unrelated", bodyText: "unrelated" })
    ];
    expect(pickBestMatch(messages, "", ["javier", "  ", "mesa"])?.id).toBe("subj");
  });

  it("returns null when not every term matches", () => {
    const messages = [msg({ id: "a", fromEmail: "x@y.com", bodyText: "Javier in Tucson" })];
    expect(pickBestMatch(messages, "", ["javier", "mesa"])).toBeNull();
  });

  it("empty filters match anything; a dated message beats an undated one", () => {
    const messages = [
      msg({ id: "dated", receivedAt: "2026-06-26T10:00:00Z" }),
      msg({ id: "undated" })
    ];
    expect(pickBestMatch(messages, "", [])?.id).toBe("dated");
  });
});

function conn(provider_config_key: string) {
  return { connection_id: "nango-conn", provider_config_key } as never;
}

describe("findMatchingInboundEmail: connection guards", () => {
  it("throws when the connection is missing", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(null as never);
    await expect(
      findMatchingInboundEmail({ businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 }, DB)
    ).rejects.toThrow("connection_not_found");
  });

  it("throws when the connection is not an email provider", async () => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(conn("google-calendar"));
    await expect(
      findMatchingInboundEmail({ businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 }, DB)
    ).rejects.toThrow("not_email_connection");
  });

  it("creates a service client when none is passed", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(DB);
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(null as never);
    await expect(
      findMatchingInboundEmail({ businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 })
    ).rejects.toThrow("connection_not_found");
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);
  });
});

describe("findMatchingInboundEmail: Gmail", () => {
  beforeEach(() => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(conn("google-mail"));
  });

  it("reads the inbox, parses messages, and returns the best match with receivedAt", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) {
        return { data: { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] } } as never;
      }
      if (endpoint.includes("/messages/m1")) {
        return {
          data: {
            payload: {
              headers: [
                { name: "From", value: "HomeLight <platform-support@homelight.com>" },
                { name: "Subject", value: "Client Details" }
              ],
              mimeType: "text/plain",
              body: { data: b64url("Phone (917) 862-8675 for Javier") }
            },
            internalDate: "1719400000000"
          }
        } as never;
      }
      if (endpoint.includes("/messages/m2")) {
        // Non-numeric internalDate → Number.isFinite(false) → receivedAt undefined.
        return {
          data: {
            payload: {
              headers: [{ name: "From", value: "other@zillow.com" }],
              mimeType: "text/plain",
              body: { data: b64url("unrelated") }
            },
            internalDate: "notanumber"
          }
        } as never;
      }
      // A valid non-matching message: a failed per-message fetch throws
      // now, so a skipped id can no longer stand in for a non-match.
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "other@zillow.com" }],
            mimeType: "text/plain",
            body: { data: b64url("unrelated") }
          },
          internalDate: "1719400000001"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Client Details",
      from: "platform-support@homelight.com",
      bodyText: "Phone (917) 862-8675 for Javier",
      receivedAt: new Date(1719400000000).toISOString()
    });
  });

  it("returns found:false (no receivedAt) when the only match has no internalDate and nothing else matches", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) return { data: { messages: [{ id: "m1" }] } } as never;
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "x@nomatch.com" }],
            mimeType: "text/plain",
            body: { data: b64url("nothing here") }
          }
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false });
  });

  it("returns found:true WITHOUT receivedAt when the match lacks internalDate", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) return { data: { messages: [{ id: "m1" }] } } as never;
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "platform-support@homelight.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          }
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "platform-support@homelight.com" });
    expect((r as { receivedAt?: string }).receivedAt).toBeUndefined();
  });

  it("handles an empty inbox listing (no messages field)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false });
  });

  it("throws when the mailbox list call fails (not connected)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await expect(
      findMatchingInboundEmail({ businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 }, DB)
    ).rejects.toThrow("email_not_connected");
  });

  /** The Gmail list query, decoded: `from:"<addr>" after:<t>` with no in:inbox. */
  function gmailQuery(endpoint: string): string {
    return decodeURIComponent(endpoint.split("q=")[1] ?? "");
  }

  it("filters by sender on the provider side, with no in:inbox, so a reply outside the inbox is found (opt-in path: only the oneshot passes these options)", async () => {
    let listEndpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) {
        listEndpoint = endpoint;
        return { data: { messages: [{ id: "m1" }] } } as never;
      }
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "platform-support@homelight.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true, failOnMessageError: true }
    );
    expect(r).toMatchObject({ found: true, from: "platform-support@homelight.com" });
    expect(gmailQuery(listEndpoint)).toContain('from:"platform-support@homelight.com"');
    expect(gmailQuery(listEndpoint)).not.toContain("in:inbox");
  });

  it("quotes a plus-address sender, so Gmail does not split it at the plus (round 6 item 1)", async () => {
    let listEndpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) {
        listEndpoint = endpoint;
        return { data: { messages: [{ id: "m1" }] } } as never;
      }
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "a+b@x.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "a+b@x.com", lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true, failOnMessageError: true }
    );
    expect(r).toMatchObject({ found: true, from: "a+b@x.com" });
    expect(gmailQuery(listEndpoint)).toContain('from:"a+b@x.com"');
    expect(gmailQuery(listEndpoint)).not.toContain("in:inbox");
  });

  it("on the default path the list query uses in:inbox and adds no from: filter even for a full address", async () => {
    let listEndpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) {
        listEndpoint = endpoint;
        return { data: { messages: [{ id: "m1" }] } } as never;
      }
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "platform-support@homelight.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "platform-support@homelight.com" });
    expect(gmailQuery(listEndpoint)).toContain("in:inbox");
    expect(gmailQuery(listEndpoint)).not.toContain("from:");
  });

  it("does not add a from: filter for a bare domain, which cannot be expressed provider-side", async () => {
    let listEndpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) {
        listEndpoint = endpoint;
        return { data: { messages: [] } } as never;
      }
      return null as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false });
    expect(gmailQuery(listEndpoint)).not.toContain("from:");
    expect(gmailQuery(listEndpoint)).toContain("after:");
  });

  it("returns found:false with unknown:true when the 25-message cap is hit with no match", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => ({ id: `m${i}` }));
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) return { data: { messages: ids } } as never;
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "other@zillow.com" }],
            mimeType: "text/plain",
            body: { data: b64url("unrelated") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false, unknown: true });
  });

  it("throws when a per-message fetch fails instead of skipping it (opt-in: only the oneshot passes failOnMessageError)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) return { data: { messages: [{ id: "m1" }] } } as never;
      return null as never;
    }) as never);

    await expect(
      findMatchingInboundEmail(
        { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", lookbackMinutes: 30 },
        DB,
        { failOnMessageError: true }
      )
    ).rejects.toThrow("email_not_connected");
  });

  it("on the default path a failed per-message fetch is skipped and the other message still matches", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      const endpoint = req.endpoint;
      if (endpoint.includes("/messages?")) return { data: { messages: [{ id: "m1" }, { id: "m2" }] } } as never;
      if (endpoint.includes("/messages/m1")) return null as never;
      return {
        data: {
          payload: {
            headers: [{ name: "From", value: "platform-support@homelight.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "platform-support@homelight.com" });
  });
});

describe("findMatchingInboundEmail: Microsoft", () => {
  beforeEach(() => {
    vi.mocked(getWorkspaceOAuthConnection).mockResolvedValue(conn("outlook"));
  });

  it("reads Graph messages, converts HTML bodies, and returns the best match", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "g1",
            subject: "Client Details",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "HTML", content: "<p>Phone for Javier</p>" },
            receivedDateTime: "2026-06-26T11:00:00Z"
          },
          {
            // plain-text body + missing subject/from → defaults branches
            id: "g2",
            body: { contentType: "text", content: "no name" }
          },
          // HTML body with no content → `?? ""` branch on the html path.
          { id: "g3", body: { contentType: "html" } },
          // Text body with no content → `?? ""` branch on the text path.
          { id: "g4", body: { contentType: "text" } }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Client Details",
      from: "platform-support@homelight.com",
      bodyText: "Phone for Javier",
      receivedAt: "2026-06-26T11:00:00Z"
    });
  });

  it("handles an empty Graph response (no value field)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);
    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false });
  });

  it("throws when the Graph call fails (not connected)", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue(null as never);
    await expect(
      findMatchingInboundEmail({ businessId: BIZ, connectionId: CONN, lookbackMinutes: 30 }, DB)
    ).rejects.toThrow("email_not_connected");
  });

  /** The Graph $filter, decoded from the endpoint. */
  function graphFilter(endpoint: string): string {
    return decodeURIComponent(endpoint.split("$filter=")[1]?.split("&$orderby")[0] ?? "");
  }

  it("reads /me/messages across all folders with a $search sender filter, so a filed-away reply is found (opt-in path: only the oneshot passes these options)", async () => {
    let endpoint = "";
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      endpoint = req.endpoint;
      return {
        data: {
          value: [
            {
              id: "g1",
              subject: "Re: Black Friday",
              from: { emailAddress: { address: "platform-support@homelight.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: recent
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "platform-support@homelight.com",
      bodyText: "Javier details",
      receivedAt: recent
    });
    expect(endpoint.startsWith("/v1.0/me/messages?")).toBe(true);
    expect(endpoint).not.toContain("mailFolders/inbox");
    expect(endpoint).toContain("$search=%22from%3Aplatform-support%40homelight.com%22");
    expect(endpoint).not.toContain("$filter=");
    expect(endpoint).not.toContain("$orderby=");
  });

  it("whenever $orderby is receivedDateTime desc, the $filter starts with receivedDateTime (Graph requires every $orderby property first, in order)", async () => {
    let endpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      endpoint = req.endpoint;
      return { data: { value: [] } } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false });
    expect(endpoint).toContain("$orderby=receivedDateTime%20desc");
    expect(graphFilter(endpoint).startsWith("receivedDateTime ge ")).toBe(true);
  });

  it("on the default path the read stays in the inbox folder with no provider sender filter even for a full address", async () => {
    let endpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      endpoint = req.endpoint;
      return {
        data: {
          value: [
            {
              id: "g1",
              subject: "Re: Black Friday",
              from: { emailAddress: { address: "platform-support@homelight.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: "2026-06-26T11:00:00Z"
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "platform-support@homelight.com",
      bodyText: "Javier details",
      receivedAt: "2026-06-26T11:00:00Z"
    });
    expect(endpoint.startsWith("/v1.0/me/mailFolders/inbox/messages?")).toBe(true);
    expect(graphFilter(endpoint)).not.toContain("from/emailAddress/address eq");
    expect(graphFilter(endpoint).startsWith("receivedDateTime ge ")).toBe(true);
  });

  it("does not add a sender filter for a bare domain, which cannot be expressed provider-side", async () => {
    let endpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      endpoint = req.endpoint;
      return { data: { value: [] } } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "homelight.com", lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false });
    expect(endpoint.startsWith("/v1.0/me/mailFolders/inbox/messages?")).toBe(true);
    expect(graphFilter(endpoint)).not.toContain("from/emailAddress/address eq");
    expect(graphFilter(endpoint)).toContain("receivedDateTime ge ");
  });

  it("returns found:false with unknown:true when the 25-message cap is hit with no match", async () => {
    const value = Array.from({ length: 25 }, (_, i) => ({
      id: `g${i}`,
      subject: "unrelated",
      from: { emailAddress: { address: "other@zillow.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: "2026-06-26T11:00:00Z"
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({ found: false, unknown: true });
  });

  it("matches a mixed-case From on the $search path, comparing lowercased addresses", async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    let endpoint = "";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      endpoint = req.endpoint;
      return {
        data: {
          value: [
            {
              id: "g1",
              subject: "Re: Black Friday",
              from: { emailAddress: { address: "Platform-Support@HomeLight.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: recent
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "Platform-Support@HomeLight.com",
      bodyText: "Javier details",
      receivedAt: recent
    });
    expect(endpoint).toContain("$search=%22from%3Aplatform-support%40homelight.com%22");
  });

  it("filters $search results by receivedDateTime in code, so an old reply is not a match", async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "g-old",
            subject: "Re: Black Friday",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: old
          },
          {
            id: "g-new",
            subject: "unrelated",
            from: { emailAddress: { address: "other@zillow.com" } },
            body: { contentType: "text", content: "unrelated" },
            receivedDateTime: recent
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false });
  });

  it("sorts $search results newest-first in code and drops a match with no receivedDateTime", async () => {
    const newer = new Date(Date.now() - 5 * 60_000).toISOString();
    const older = new Date(Date.now() - 20 * 60_000).toISOString();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "g-older",
            subject: "Older reply",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: older
          },
          {
            id: "g-newer",
            subject: "Newer reply",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: newer
          },
          {
            id: "g-dateless",
            subject: "Dateless reply",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "text", content: "Javier details" }
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Newer reply",
      from: "platform-support@homelight.com",
      bodyText: "Javier details",
      receivedAt: newer
    });
  });

  it("drops a dateless-only match on the $search path, since it cannot be proven recent", async () => {
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "g-dateless",
            subject: "Dateless reply",
            from: { emailAddress: { address: "platform-support@homelight.com" } },
            body: { contentType: "text", content: "Javier details" }
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false });
  });

  it("excludes a $search hit from another address, comparing lowercased addresses", async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: {
        value: [
          {
            id: "g1",
            subject: "Re: Black Friday",
            from: { emailAddress: { address: "other@zillow.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: recent
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false });
  });

  it("keeps the cap-means-unknown rule on the $search path when the page is full with no match", async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const value = Array.from({ length: 25 }, (_, i) => ({
      id: `g${i}`,
      subject: "unrelated",
      from: { emailAddress: { address: "other@zillow.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: recent
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false, unknown: true });
  });

  it("returns a clean miss on the $search path when all 25 hits are older than the run start (n4sC)", async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const value = Array.from({ length: 25 }, (_, i) => ({
      id: `g${i}`,
      subject: "unrelated",
      from: { emailAddress: { address: "platform-support@homelight.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: old
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false });
  });

  it("still reports unknown on the $search path when all 25 hits are in-window with no match (n4sC)", async () => {
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const value = Array.from({ length: 25 }, (_, i) => ({
      id: `g${i}`,
      subject: "unrelated",
      from: { emailAddress: { address: "platform-support@homelight.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: recent
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false, unknown: true });
  });

  it("keeps the cap on the $search path when one of the 25 hits has no receivedDateTime, failing closed (n4sC)", async () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const value = [
      {
        id: "g-dateless",
        subject: "unrelated",
        from: { emailAddress: { address: "platform-support@homelight.com" } },
        body: { contentType: "text", content: "unrelated" }
      },
      ...Array.from({ length: 24 }, (_, i) => ({
        id: `g${i}`,
        subject: "unrelated",
        from: { emailAddress: { address: "platform-support@homelight.com" } },
        body: { contentType: "text", content: "unrelated" },
        receivedDateTime: old
      }))
    ];
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "platform-support@homelight.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false, unknown: true });
  });
});
