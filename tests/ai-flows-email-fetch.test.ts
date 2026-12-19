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

import {
  emailSubjectIsHomeLightContact,
  emailSubjectNamesFirstName,
  findMatchingInboundEmail,
  pickBestMatch
} from "@/lib/ai-flows/email-fetch";
import {
  isHomeLightContactEmailSubject,
  subjectNamesFirstName
} from "../supabase/functions/_shared/ai_flows/homelight_contact_retry";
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
        fromEmail: "redacted22@example.com",
        bodyText: "Client Details for Javier",
        receivedAt: "2026-06-26T10:00:00Z"
      }),
      msg({
        id: "new",
        fromEmail: "redacted22@example.com",
        bodyText: "Client Details for Javier",
        receivedAt: "2026-06-26T11:00:00Z"
      })
    ];
    expect(pickBestMatch(messages, "example.com", ["javier"])?.id).toBe("new");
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
      msg({ id: "b", fromEmail: "redacted22@example.com", bodyText: "Javier" })
    ];
    expect(pickBestMatch(messages, "example.com", [])?.id).toBe("b");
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

  it("matches a first name as a whole word, so Tim does not match Timeframe", () => {
    const javier = msg({
      id: "javier",
      fromEmail: "alerts@homelight.com",
      subject: "Contact information for Javier Mairena",
      bodyText: "Timeframe: 1-3 months. Phone 480-555-0199.",
      receivedAt: "2026-12-07T18:00:00Z"
    });
    const tim = msg({
      id: "tim",
      fromEmail: "alerts@homelight.com",
      subject: "Contact information for Tim K.",
      bodyText: "Phone 480-555-0100. Email tim@example.com.",
      receivedAt: "2026-12-07T17:00:00Z"
    });
    // Javier's email is newer, but Timeframe is not the name Tim. The older
    // contact email for Tim is the match.
    expect(pickBestMatch([javier, tim], "homelight.com", ["Tim"])?.id).toBe("tim");
    expect(pickBestMatch([javier], "homelight.com", ["Tim"])).toBeNull();
    // A price fragment stays a substring, including inside a longer number.
    expect(pickBestMatch([msg({ id: "price", bodyText: "listed at 14290" })], "", ["429"])?.id).toBe(
      "price"
    );
  });

  it("skips a newer email whose subject is not this lead's contact email", () => {
    const javier = msg({
      id: "javier",
      fromEmail: "alerts@homelight.com",
      subject: "Contact information for Javier Mairena",
      bodyText: "Please call Tim about the timeframe.",
      receivedAt: "2026-12-07T18:00:00Z"
    });
    const tim = msg({
      id: "tim",
      fromEmail: "alerts@homelight.com",
      subject: "Contact information for Tim K.",
      bodyText: "Client details for Tim.",
      receivedAt: "2026-12-07T17:00:00Z"
    });
    const referral = msg({
      id: "referral",
      fromEmail: "alerts@homelight.com",
      subject: "New Referral: Tim Smith",
      bodyText: "Tim is a seller in Mesa.",
      receivedAt: "2026-12-07T16:00:00Z"
    });
    expect(
      pickBestMatch([javier, tim, referral], "homelight.com", ["Tim"], {
        subjectFirstName: "Tim",
        requireHomeLightSubject: true // pragma: allowlist secret
      })?.id
    ).toBe("tim");
    // Without the contact-email prefix, the New Referral subject still names Tim.
    expect(
      pickBestMatch([referral], "homelight.com", ["Tim"], { subjectFirstName: "Tim" })?.id
    ).toBe("referral");
    expect(
      pickBestMatch([javier], "homelight.com", ["Tim"], { subjectFirstName: "Tim" })
    ).toBeNull();
  });

  it("matches an accented first name as a whole word, so José does not match Joséfina", () => {
    const longer = msg({
      id: "longer",
      subject: "Note",
      bodyText: "See Joséfina today",
      receivedAt: "2026-12-07T18:00:00Z"
    });
    const jose = msg({
      id: "jose",
      subject: "Contact information for José",
      bodyText: "Phone for José",
      receivedAt: "2026-12-07T17:00:00Z"
    });
    expect(pickBestMatch([longer, jose], "", ["José"])?.id).toBe("jose");
    expect(pickBestMatch([longer], "", ["José"])).toBeNull();
  });

  it("does not treat this lead's referral alert as a contact-email match", () => {
    const alert = msg({
      id: "alert",
      fromEmail: "alerts@homelight.com",
      subject: "New Referral: Tim Smith",
      bodyText: "Tim is a seller in Mesa.",
      receivedAt: "2026-12-07T18:00:00Z"
    });
    const other = msg({
      id: "other",
      fromEmail: "alerts@homelight.com",
      subject: "Weekly digest",
      bodyText: "No lead named here.",
      receivedAt: "2026-12-07T17:00:00Z"
    });
    expect(
      pickBestMatch([alert, other], "homelight.com", ["Tim"], {
        subjectFirstName: "Tim",
        requireHomeLightSubject: true // pragma: allowlist secret
      })
    ).toBeNull();
  });
});

describe("email subject name check stays in lockstep with the worker", () => {
  const cases: Array<[string, string, boolean, boolean]> = [
    ["Contact information for Tim K.", "Tim", true, true], // pragma: allowlist secret
    ["Contact information for Javier Mairena", "Tim", false, false],
    ["Contact information for Josephine King", "Joseph", false, false],
    ["Contact information for Joseph King", "Jo", false, false],
    ["New Referral: Tim Smith", "Tim", true, false], // pragma: allowlist secret
    ["Timeframe update", "Tim", false, false],
    ["", "Tim", false, false],
    ["Contact information for Tim K.", "", false, false],
    ["Contact information for José García", "José", true, true], // pragma: allowlist secret
    ["Contact information for Joséfina García", "José", false, false]
  ];

  it("agrees with subjectNamesFirstName and isHomeLightContactEmailSubject", () => {
    for (const [subject, name, names, contact] of cases) {
      expect(emailSubjectNamesFirstName(subject, name)).toBe(subjectNamesFirstName(subject, name));
      expect(emailSubjectNamesFirstName(subject, name)).toBe(names);
      expect(emailSubjectIsHomeLightContact(subject, name)).toBe(
        isHomeLightContactEmailSubject(subject, name)
      );
      expect(emailSubjectIsHomeLightContact(subject, name)).toBe(contact);
    }
    expect(emailSubjectNamesFirstName(null, undefined)).toBe(false);
    expect(emailSubjectNamesFirstName("Tim", null)).toBe(false);
    expect(emailSubjectIsHomeLightContact(null, "Tim")).toBe(false);
    expect(emailSubjectIsHomeLightContact(undefined, null)).toBe(false);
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

  it("returns a clean miss when the only message fails the subject guard", async () => {
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      if (req.endpoint.includes("/messages?")) {
        return { data: { messages: [{ id: "m1" }] } } as never;
      }
      return {
        data: {
          payload: {
            headers: [
              { name: "From", value: "HomeLight <alerts@example.com>" },
              { name: "Subject", value: "Contact information for Javier Mairena" }
            ],
            mimeType: "text/plain",
            body: { data: b64url("Please call Tim about the timeframe.") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);
    const result = await findMatchingInboundEmail(
      {
        businessId: BIZ,
        connectionId: CONN,
        fromContains: "example.com",
        bodyContains: ["Tim"],
        lookbackMinutes: 30,
        subjectFirstName: "Tim",
        requireHomeLightSubject: true // pragma: allowlist secret
      },
      DB
    );
    expect(result).toEqual({ found: false });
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
                { name: "From", value: "HomeLight <redacted22@example.com>" },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Client Details",
      from: "redacted22@example.com",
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
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", lookbackMinutes: 30 },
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
            headers: [{ name: "From", value: "redacted22@example.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          }
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "redacted22@example.com" });
    expect((r as { receivedAt?: string }).receivedAt).toBeUndefined();
  });

  it("reads the html part when the plain part is only the subject", async () => {
    const subject = "Your receipt from Example Co";
    vi.mocked(workspaceProxyForBusiness).mockImplementation((async (_biz: string, _link: unknown, req: { endpoint: string }) => {
      if (req.endpoint.includes("/messages?")) {
        return { data: { messages: [{ id: "m1" }] } } as never;
      }
      return {
        data: {
          payload: {
            headers: [
              { name: "From", value: "billing@example.com" },
              { name: "Subject", value: subject }
            ],
            mimeType: "multipart/mixed",
            parts: [
              {
                mimeType: "multipart/alternative",
                parts: [
                  { mimeType: "text/plain", body: { data: b64url(subject) } },
                  {
                    mimeType: "text/html",
                    body: { data: b64url("<p>Amount paid: $42.00</p>") }
                  }
                ]
              },
              {
                mimeType: "application/octet-stream",
                filename: "Invoice-1001.pdf",
                body: { size: 1234, attachmentId: "att-1" }
              }
            ]
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);
    const r = await findMatchingInboundEmail(
      {
        businessId: BIZ,
        connectionId: CONN,
        fromContains: "example.com",
        bodyContains: ["$42.00"],
        lookbackMinutes: 30
      },
      DB
    );
    expect(r).toMatchObject({ found: true, subject });
    expect((r as { bodyText?: string }).bodyText).toContain("Amount paid: $42.00");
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
            headers: [{ name: "From", value: "redacted22@example.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true, failOnMessageError: true }
    );
    expect(r).toMatchObject({ found: true, from: "redacted22@example.com" });
    expect(gmailQuery(listEndpoint)).toContain('from:"redacted22@example.com"');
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
            headers: [{ name: "From", value: "redacted22@example.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "redacted22@example.com" });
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
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", lookbackMinutes: 30 },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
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
        { businessId: BIZ, connectionId: CONN, fromContains: "example.com", lookbackMinutes: 30 },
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
            headers: [{ name: "From", value: "redacted22@example.com" }],
            mimeType: "text/plain",
            body: { data: b64url("Javier details") }
          },
          internalDate: "1719400000000"
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toMatchObject({ found: true, from: "redacted22@example.com" });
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
            from: { emailAddress: { address: "redacted22@example.com" } },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Client Details",
      from: "redacted22@example.com",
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
              from: { emailAddress: { address: "redacted22@example.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: recent
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "redacted22@example.com",
      bodyText: "Javier details",
      receivedAt: recent
    });
    expect(endpoint.startsWith("/v1.0/me/messages?")).toBe(true);
    expect(endpoint).not.toContain("mailFolders/inbox");
    expect(endpoint).toContain("$search=%22from%3Aredacted22%40example.com%22");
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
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
              from: { emailAddress: { address: "redacted22@example.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: "2026-06-26T11:00:00Z"
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "redacted22@example.com",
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
      { businessId: BIZ, connectionId: CONN, fromContains: "example.com", lookbackMinutes: 30 },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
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
              from: { emailAddress: { address: "redacted22@example.com" } },
              body: { contentType: "text", content: "Javier details" },
              receivedDateTime: recent
            }
          ]
        }
      } as never;
    }) as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { allFolders: true, providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Re: Black Friday",
      from: "redacted22@example.com",
      bodyText: "Javier details",
      receivedAt: recent
    });
    expect(endpoint).toContain("$search=%22from%3Aredacted22%40example.com%22");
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
            from: { emailAddress: { address: "redacted22@example.com" } },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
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
            from: { emailAddress: { address: "redacted22@example.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: older
          },
          {
            id: "g-newer",
            subject: "Newer reply",
            from: { emailAddress: { address: "redacted22@example.com" } },
            body: { contentType: "text", content: "Javier details" },
            receivedDateTime: newer
          },
          {
            id: "g-dateless",
            subject: "Dateless reply",
            from: { emailAddress: { address: "redacted22@example.com" } },
            body: { contentType: "text", content: "Javier details" }
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({
      found: true,
      subject: "Newer reply",
      from: "redacted22@example.com",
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
            from: { emailAddress: { address: "redacted22@example.com" } },
            body: { contentType: "text", content: "Javier details" }
          }
        ]
      }
    } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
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
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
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
      from: { emailAddress: { address: "redacted22@example.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: old
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", lookbackMinutes: 30 },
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
      from: { emailAddress: { address: "redacted22@example.com" } },
      body: { contentType: "text", content: "unrelated" },
      receivedDateTime: recent
    }));
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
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
        from: { emailAddress: { address: "redacted22@example.com" } },
        body: { contentType: "text", content: "unrelated" }
      },
      ...Array.from({ length: 24 }, (_, i) => ({
        id: `g${i}`,
        subject: "unrelated",
        from: { emailAddress: { address: "redacted22@example.com" } },
        body: { contentType: "text", content: "unrelated" },
        receivedDateTime: old
      }))
    ];
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { value } } as never);

    const r = await findMatchingInboundEmail(
      { businessId: BIZ, connectionId: CONN, fromContains: "redacted22@example.com", bodyContains: ["Javier"], lookbackMinutes: 30 },
      DB,
      { providerSenderFilter: true }
    );
    expect(r).toEqual({ found: false, unknown: true });
  });
});
