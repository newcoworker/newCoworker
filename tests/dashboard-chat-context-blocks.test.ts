process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
/**
 * Shared owner-operator context blocks
 * (src/lib/dashboard-chat/context-blocks.ts): the connected-integrations
 * ground-truth line and the business identity/memory block, provider label
 * arms, clipping, and the best-effort failure contract. Used by BOTH the
 * dashboard chat route and the owner-over-SMS turn.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  BUSINESS_CONTEXT_MAX_CHARS,
  buildBusinessContextBlock,
  buildIntegrationsStatusLine
} from "@/lib/dashboard-chat/context-blocks";

const BIZ = "11111111-1111-4111-8111-111111111111";

function noDid() {
  return vi.fn(async () => null);
}

describe("buildIntegrationsStatusLine", () => {
  it("labels every calendar provider arm and both mailbox arms", async () => {
    for (const [provider, needle] of [
      ["calendly", "cannot book on their behalf"],
      ["vagaro", "Vagaro"],
      ["google", "Google Calendar"],
      ["microsoft", "Outlook Calendar"],
      ["caldav", "CalDAV"],
      ["something-new", "something-new"] // unknown provider falls back to the raw key
    ] as const) {
      const line = await buildIntegrationsStatusLine(BIZ, {
        resolveCalendar: vi.fn(async () => ({ provider })) as never,
        resolveEmail: vi.fn(async () => ({ provider: "microsoft" })) as never,
        fetchCoworkerDid: noDid()
      });
      expect(line).toContain(needle);
      expect(line).toContain("Microsoft mailbox connected");
    }

    const googleMail = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => ({ provider: "google" })) as never,
      fetchCoworkerDid: noDid()
    });
    expect(googleMail).toContain("Calendar: not connected");
    expect(googleMail).toContain("Google mailbox connected");

    const nothing = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => null) as never,
      fetchCoworkerDid: noDid()
    });
    expect(nothing).toContain("Email mailbox: not connected");

    const several = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      listMailSenders: vi.fn(async () => [
        { email: "redacted05@example.com" },
        { email: "redacted03@example.com" },
        { email: "redacted04@example.com" }
      ]),
      fetchCoworkerDid: noDid()
    });
    expect(several).toContain("redacted05@example.com");
    expect(several).toContain("redacted03@example.com");
    expect(several).toContain("redacted04@example.com");
    expect(several).toContain("never say only one");
    expect(nothing).toContain("never guess");
    expect(nothing).toContain("Coworker phone: not assigned");
  });

  it("falls back to the single mailbox when the address list is empty", async () => {
    // A connection can send with no email stored in its metadata. An empty
    // address list must not override that into "not connected".
    const resolveEmail = vi.fn(async () => ({ provider: "google" }));
    const legacy = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: resolveEmail as never,
      listMailSenders: vi.fn(async () => []),
      fetchCoworkerDid: noDid()
    });
    expect(legacy).toContain("Email mailbox: Google mailbox connected");
    expect(resolveEmail).toHaveBeenCalledOnce();

    const stillNone = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => null) as never,
      listMailSenders: vi.fn(async () => [{ email: "not-an-email" }]),
      fetchCoworkerDid: noDid()
    });
    expect(stillNone).toContain("Email mailbox: not connected");
  });

  it("omits the line when the mailbox list throws", async () => {
    const line = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => ({ provider: "google" })) as never,
      listMailSenders: vi.fn(async () => {
        throw new Error("db blip");
      }),
      fetchCoworkerDid: noDid()
    });
    expect(line).toBeNull();
  });

  it("names the coworker DID and refuses to invent one when the lookup fails", async () => {
    const assigned = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => null) as never,
      fetchCoworkerDid: vi.fn(async () => ({ to_e164: "+14805550116" }))
    });
    expect(assigned).toContain("+14805550116");
    expect(assigned).toContain("Never substitute a number the owner described as personal");

    const down = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => null) as never,
      fetchCoworkerDid: vi.fn(async () => {
        throw new Error("routes down");
      })
    });
    expect(down).toContain("Coworker phone: unavailable this turn");
    expect(down).toContain("Calendar: not connected");

    const blown = await buildIntegrationsStatusLine(BIZ, {
      resolveCalendar: vi.fn(async () => null) as never,
      resolveEmail: vi.fn(async () => null) as never,
      fetchCoworkerDid: vi.fn(async () => {
        throw "string blast";
      })
    });
    expect(blown).toContain("unavailable this turn");
  });

  it("degrades to null when a resolver throws (Error and non-Error)", async () => {
    for (const thrown of [new Error("nango down"), "string blast"]) {
      const line = await buildIntegrationsStatusLine(BIZ, {
        resolveCalendar: vi.fn(async () => {
          throw thrown;
        }) as never,
        resolveEmail: vi.fn(async () => null) as never,
        fetchCoworkerDid: noDid()
      });
      expect(line).toBeNull();
    }
  });
});

describe("buildBusinessContextBlock, custom tables digest", () => {
  it("is OFF unless the surface asks, so the email coworker never sees it", async () => {
    // That block goes into the prospect-facing email coworker's prompt too.
    // Table and column names are the owner's business, so a surface has to
    // opt in and a caller that forgets gets silence rather than a leak.
    const fetchTables = vi.fn(async () => []);
    const block = await buildBusinessContextBlock("biz", {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchTables: fetchTables as never
    });
    expect(fetchTables).not.toHaveBeenCalled();
    expect(block).toContain("# identity.md");
    expect(block).not.toContain("# tables.md");
  });

  const TABLE = {
    id: "tbl-1",
    businessId: BIZ,
    name: "Properties",
    description: null,
    icon: "home" as const,
    rowLink: "standalone" as const,
    fields: [
      { id: "address", label: "Address", type: "text" as const, required: false, enabled: true }
    ],
    position: 0,
    deletedAt: null,
    createdAt: "",
    updatedAt: ""
  };

  it("names the owner's tables and their columns, so the coworker knows they exist", async () => {
    // Without this it can only learn a table exists by spending a tool call,
    // so it never volunteers "you have an Equipment table".
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => [TABLE]) as never,
      countRows: vi.fn(async () => new Map([["tbl-1", 42]])) as never
    }, { includeCustomTables: true });
    expect(block).toContain("# tables.md");
    expect(block).toContain("**Properties** (standalone, 42 rows): Address");
  });

  it("reads zero rows for a table the count query never mentioned", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "X", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => [TABLE]) as never,
      countRows: vi.fn(async () => new Map()) as never
    }, { includeCustomTables: true });
    expect(block).toContain("0 rows");
  });

  it("returns a block for a business that has ONLY tables", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => [TABLE]) as never,
      countRows: vi.fn(async () => new Map()) as never
    }, { includeCustomTables: true });
    expect(block).toContain("# tables.md");
    expect(block).not.toContain("# identity.md");
  });

  it("skips the count query entirely when there are no tables", async () => {
    const countRows = vi.fn(async () => new Map());
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "X", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => []) as never,
      countRows: countRows as never
    }, { includeCustomTables: true });
    expect(countRows).not.toHaveBeenCalled();
    expect(block).not.toContain("# tables.md");
  });

  it("keeps identity and memory when the tables read fails", async () => {
    // The tables digest is a nice-to-have; identity and memory are the
    // load-bearing half and must not go down with it.
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => {
        throw new Error("tables down");
      }) as never
    }, { includeCustomTables: true });
    expect(block).toContain("# identity.md");
    expect(block).not.toContain("# tables.md");
  });

  it("logs a non-Error throw without losing the block either", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchTables: vi.fn(async () => {
        throw "not an error";
      }) as never
    }, { includeCustomTables: true });
    expect(block).toContain("# identity.md");
  });

  it("still returns null when everything is empty", async () => {
    expect(
      await buildBusinessContextBlock(BIZ, {
        fetchConfig: vi.fn(async () => ({ identity_md: "", memory_md: "" })) as never,
        fetchTables: vi.fn(async () => []) as never,
        countRows: vi.fn(async () => new Map()) as never
      }, { includeCustomTables: true })
    ).toBeNull();
  });
});

describe("buildBusinessContextBlock", () => {
  it("includes identity (head-clipped) and memory (tail-clipped)", async () => {
    const longIdentity = "I".repeat(BUSINESS_CONTEXT_MAX_CHARS + 50);
    const longMemory = `OLD-${"M".repeat(BUSINESS_CONTEXT_MAX_CHARS + 50)}NEWEST`;
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({
        identity_md: longIdentity,
        memory_md: longMemory
      })) as never
    });
    expect(block).toContain("YOUR BUSINESS CONFIGURATION");
    expect(block).toContain("… (truncated)");
    expect(block).toContain("… (older content truncated)");
    // Tail clip keeps the newest memory content.
    expect(block).toContain("NEWEST");
    expect(block).not.toContain("OLD-");
  });

  it("handles identity-only, memory-only, and empty configs", async () => {
    const identityOnly = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never
    });
    expect(identityOnly).toContain("# identity.md");
    expect(identityOnly).not.toContain("# memory.md");

    const memoryOnly = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "  ", memory_md: "- rule" })) as never
    });
    expect(memoryOnly).toContain("# memory.md");
    expect(memoryOnly).not.toContain("# identity.md");

    const priced = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({
        identity_md: "Management is $100 a week. Meta has no minimum.",
        memory_md: "- Offer: $200 a week\n- Keep replies short"
      })) as never
    });
    expect(priced).toContain("knowledge document wins");
    expect(priced).not.toContain("$200");
    expect(priced).toContain("Keep replies short");
    expect(priced).toContain("$100 a week");

    expect(
      await buildBusinessContextBlock(BIZ, {
        fetchConfig: vi.fn(async () => ({ identity_md: "", memory_md: "" })) as never
      })
    ).toBeNull();
    expect(
      await buildBusinessContextBlock(BIZ, {
        fetchConfig: vi.fn(async () => null) as never
      })
    ).toBeNull();
    // Nullish fields tolerated.
    expect(
      await buildBusinessContextBlock(BIZ, {
        fetchConfig: vi.fn(async () => ({})) as never
      })
    ).toBeNull();
  });

  it("degrades to null when the config read throws (Error and non-Error)", async () => {
    for (const thrown of [new Error("db down"), 42]) {
      expect(
        await buildBusinessContextBlock(BIZ, {
          fetchConfig: vi.fn(async () => {
            throw thrown;
          }) as never
        })
      ).toBeNull();
    }
  });

  it("puts the hold-off first, drops quote-freely, and redacts the contested values", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({
        identity_md: "Business: X. Our rate is $100/week. Ad spend is $30/day.",
        memory_md: "The owner confirmed the price is $100/week."
      })) as never,
      fetchConflicts: vi.fn(async () => [
        {
          id: "conflict-1",
          business_id: BIZ,
          fact_key: "price",
          fact_label: "price",
          kind: "price",
          values: [
            {
              displayValue: "$100/week",
              displayValues: ["$100/week"],
              normalized: (100 * 52) / 12,
              locations: [{ source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }]
            },
            {
              displayValue: "$200/week",
              displayValues: ["$200/week"],
              normalized: (200 * 52) / 12,
              locations: [
                {
                  source: "flow",
                  location: "flow KYP Leads",
                  excerpt: "$200/week",
                  ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
                }
              ]
            }
          ],
          status: "open",
          detected_at: "2026-11-20T15:00:00Z",
          resolved_at: null,
          resolved_by: null,
          resolution: null,
          alerted_at: null,
          created_at: "2026-11-20T15:00:00Z",
          updated_at: "2026-11-20T15:00:00Z"
        }
      ]) as never
    });
    expect(block).toContain("Do not quote the business's price");
    expect(block).toContain("say you will confirm it with the owner");
    // The hold-off overrides the quote-freely line and sits ahead of the
    // identity and memory it constrains.
    expect(block).not.toContain("quote from it freely");
    const text = block ?? "";
    expect(text.indexOf("UNCONFIRMED FACTS")).toBeLessThan(text.indexOf("# identity.md"));
    // Neither contested value appears verbatim anywhere in the block,
    // and the undisputed daily figure survives untouched.
    expect(block).not.toContain("$100/week");
    expect(block).not.toContain("$200/week");
    expect(block).toContain("Our rate is [unconfirmed]");
    expect(block).toContain("Ad spend is $30/day");
  });

  it("builds the block without the note when the conflicts read fails", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchConflicts: vi.fn(async () => {
        throw new Error("conflicts read failed");
      }) as never
    });
    expect(block).toContain("# identity.md");
    expect(block).not.toContain("Do not quote the business's price");
  });

  it("builds the block without the note when the conflicts read fails with a non-Error", async () => {
    const block = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "Business: X", memory_md: "" })) as never,
      fetchConflicts: vi.fn(async () => {
        throw 42;
      }) as never
    });
    expect(block).toContain("# identity.md");
    expect(block).not.toContain("Do not quote the business's price");
  });
});
