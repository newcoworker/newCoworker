/**
 * Server-side voice call brand scope (src/lib/voice-tools/call-brand.ts):
 * session stamp first, re-resolution from evidence when there is no
 * stamp, activation gate, fail-closed config reads, and the booking
 * link swap for voice tool sends. Synthetic brands and +1555 numbers.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => {
    throw new Error("no client in tests");
  })
}));
import {
  brandBookingPage,
  brandBookingUrl,
  resolveCallBrandScope,
  swapVoiceToolBookingLink,
  type BrandBookingPage
} from "@/lib/voice-tools/call-brand";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CALLER = "+15550002001";
const BRAND_CONFIG = {
  brands: [
    {
      key: "brandx",
      displayName: "Brand X",
      tagMapping: { "brandx-lead": "brandx" },
      numbers: ["+15550001001"]
    },
    {
      key: "brandy",
      displayName: "Brand Y",
      tagMapping: { "brandy-lead": "brandy" },
      numbers: ["+15550001002"]
    }
  ]
};

type Result = { data?: unknown; error?: { message: string } | null };

function makeDb(script: Record<string, Result[]>) {
  const queues = new Map(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const calls: string[] = [];
  const from = (table: string) => {
    calls.push(table);
    const result = queues.get(table)?.shift() ?? { data: null, error: null };
    const settled = { data: result.data ?? null, error: result.error ?? null };
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "in", "or", "order", "limit"]) {
      builder[m] = () => builder;
    }
    builder.maybeSingle = async () => settled;
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(settled).then(resolve, reject);
    return builder;
  };
  return { db: { from }, calls };
}

const bizActive = { data: { brand_config: BRAND_CONFIG }, error: null };
const noRow = { data: null, error: null };

describe("resolveCallBrandScope activation gate", () => {
  it("inactive when brand_config is null, with no evidence queries", async () => {
    const { db, calls } = makeDb({
      businesses: [{ data: { brand_config: null }, error: null }]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
      db as never
    );
    expect(scope).toEqual({ active: false, config: null, brandKey: null, identity: null });
    expect(calls).toEqual(["businesses"]);
  });

  it("inactive when brand_config is malformed or the business is missing", async () => {
    const malformed = makeDb({
      businesses: [{ data: { brand_config: { brands: "nope" } }, error: null }]
    });
    expect(
      (await resolveCallBrandScope({ businessId: BIZ }, malformed.db as never)).active
    ).toBe(false);
    const missing = makeDb({ businesses: [noRow] });
    expect(
      (await resolveCallBrandScope({ businessId: BIZ }, missing.db as never)).active
    ).toBe(false);
  });

  it("fails closed (active, no brand) when the config read errors or throws", async () => {
    const errored = makeDb({
      businesses: [{ data: null, error: { message: "boom" } }]
    });
    const scope = await resolveCallBrandScope({ businessId: BIZ }, errored.db as never);
    expect(scope).toEqual({ active: true, config: null, brandKey: null, identity: null });

    const throwing = {
      from: () => {
        throw new Error("down");
      }
    };
    const thrown = await resolveCallBrandScope({ businessId: BIZ }, throwing as never);
    expect(thrown.active).toBe(true);
    expect(thrown.identity).toBeNull();
  });
});

describe("resolveCallBrandScope session stamp", () => {
  it("reads the persisted context.brand and skips re-resolution", async () => {
    const { db, calls } = makeDb({
      businesses: [bizActive],
      voice_handoff_sessions: [
        { data: { context: { brand: "brandy", outbound: true }, from_e164: CALLER }, error: null }
      ]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
      db as never
    );
    expect(scope.brandKey).toBe("brandy");
    expect(scope.identity).toEqual({ key: "brandy", displayName: "Brand Y" });
    expect(calls).toEqual(["businesses", "voice_handoff_sessions"]);
  });

  it("re-resolves when the stamp is null, absent, or no longer defined", async () => {
    for (const context of [{ brand: null }, {}, { brand: "ghost" }, null]) {
      const { db } = makeDb({
        businesses: [bizActive],
        voice_handoff_sessions: [
          { data: { context, from_e164: CALLER }, error: null },
          { data: [], error: null }
        ],
        contacts: [
          {
            data: { tags: ["brandx-lead"], lead_source: null, customer_e164: CALLER, alias_e164s: [] },
            error: null
          }
        ],
        sms_rowboat_threads: [{ data: [], error: null }]
      });
      const scope = await resolveCallBrandScope(
        { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
        db as never
      );
      expect(scope.brandKey).toBe("brandx");
    }
  });

  it("a session read failure removes that evidence, re-resolution still runs", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      voice_handoff_sessions: [
        { data: null, error: { message: "boom" } },
        { data: [{ context: { brand: "brandy" } }], error: null }
      ],
      contacts: [noRow],
      sms_rowboat_threads: [{ data: [], error: null }]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
      db as never
    );
    expect(scope.brandKey).toBe("brandy");
  });
});

describe("resolveCallBrandScope re-resolution evidence", () => {
  it("inbound DID wins when the bridge passes the business number", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      contacts: [
        {
          data: { tags: ["brandx-lead"], lead_source: null, customer_e164: CALLER, alias_e164s: [] },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [], error: null }],
      voice_handoff_sessions: [{ data: [], error: null }]
    });
    const scope = await resolveCallBrandScope(
      {
        businessId: BIZ,
        callerE164: CALLER,
        businessNumberE164: "+15550001002",
        direction: "inbound"
      },
      db as never
    );
    expect(scope.brandKey).toBe("brandy");
  });

  it("unstamped session re-resolves from the persisted called number", async () => {
    // The bridge stamps business_number_e164 next to a null brand, and
    // handoff sessions carry the called DID as context.to_e164. Either
    // way the called-number-wins rule must beat contact evidence when
    // the tool envelope carries no business number.
    for (const [context, expected] of [
      [{ brand: null, business_number_e164: "+15550001002" }, "brandy"],
      [{ to_e164: "+15550001001" }, "brandx"],
      [{ brand: null, business_number_e164: "junk", to_e164: "+15550001002" }, "brandy"]
    ] as const) {
      const { db } = makeDb({
        businesses: [bizActive],
        voice_handoff_sessions: [
          { data: { context, from_e164: CALLER }, error: null },
          { data: [], error: null }
        ],
        contacts: [
          {
            data: {
              tags: [expected === "brandy" ? "brandx-lead" : "brandy-lead"],
              lead_source: null,
              customer_e164: CALLER,
              alias_e164s: []
            },
            error: null
          }
        ],
        sms_rowboat_threads: [{ data: [], error: null }]
      });
      const scope = await resolveCallBrandScope(
        { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
        db as never
      );
      expect(scope.brandKey).toBe(expected);
    }
  });

  it("outbound ignores the DID and uses contact, stored SMS, then prior call", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      contacts: [
        {
          data: {
            tags: [],
            lead_source: null,
            customer_e164: "+15550002009",
            alias_e164s: [CALLER, "not-a-number", 42]
          },
          error: null
        }
      ],
      sms_rowboat_threads: [
        { data: [{ brand: null }, { brand: "brandx" }], error: null }
      ],
      voice_handoff_sessions: [{ data: [{ context: { brand: "brandy" } }], error: null }]
    });
    const scope = await resolveCallBrandScope(
      {
        businessId: BIZ,
        callerE164: CALLER,
        businessNumberE164: "+15550001002",
        direction: "outbound"
      },
      db as never
    );
    expect(scope.brandKey).toBe("brandx");
  });

  it("drops a supplied business number when direction is unknown and no session row proves it", async () => {
    // Regression (Bugbot PRRT_kwDOOKLE_c7GjzNU): an older bridge sent
    // businessNumberE164 on every call, so on an outbound call with a
    // missing or unreadable session row the from DID was treated as
    // the called number and picked the wrong brand. With no explicit
    // direction and no session context, the supplied number must not
    // count; contact evidence decides instead.
    for (const sessionResult of [noRow, { data: null, error: { message: "boom" } }]) {
      const { db } = makeDb({
        businesses: [bizActive],
        voice_handoff_sessions: [sessionResult, { data: [], error: null }],
        contacts: [
          {
            data: {
              tags: ["brandx-lead"],
              lead_source: null,
              customer_e164: CALLER,
              alias_e164s: []
            },
            error: null
          }
        ],
        sms_rowboat_threads: [{ data: [], error: null }]
      });
      const scope = await resolveCallBrandScope(
        {
          businessId: BIZ,
          callControlId: "call-1",
          callerE164: CALLER,
          businessNumberE164: "+15550001002"
        },
        db as never
      );
      expect(scope.brandKey).toBe("brandx");
    }
  });

  it("explicit outbound direction drops the from DID even with no session row", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      voice_handoff_sessions: [noRow, { data: [], error: null }],
      contacts: [
        {
          data: {
            tags: ["brandx-lead"],
            lead_source: null,
            customer_e164: CALLER,
            alias_e164s: []
          },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [], error: null }]
    });
    const scope = await resolveCallBrandScope(
      {
        businessId: BIZ,
        callControlId: "call-1",
        callerE164: CALLER,
        businessNumberE164: "+15550001002",
        direction: "outbound"
      },
      db as never
    );
    expect(scope.brandKey).toBe("brandx");
  });

  it("falls back to the session from_e164 and the prior call brand", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      voice_handoff_sessions: [
        { data: { context: { outbound: true }, from_e164: CALLER }, error: null },
        {
          data: [{ context: { brand: "  " } }, { context: null }, { context: { brand: "brandy" } }],
          error: null
        }
      ],
      contacts: [{ data: null, error: { message: "boom" } }],
      sms_rowboat_threads: [{ data: null, error: { message: "boom" } }]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1" },
      db as never
    );
    expect(scope.brandKey).toBe("brandy");
  });

  it("no usable other party resolves to null on an active tenant", async () => {
    const { db, calls } = makeDb({ businesses: [bizActive] });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callerE164: "not-a-number" },
      db as never
    );
    expect(scope.active).toBe(true);
    expect(scope.brandKey).toBeNull();
    expect(calls).toEqual(["businesses"]);
  });

  it("evidence read throws degrade to null, never throw", async () => {
    const throwingFrom = (table: string) => {
      if (table === "businesses") {
        const builder: Record<string, unknown> = {};
        builder.select = () => builder;
        builder.eq = () => builder;
        builder.maybeSingle = async () => bizActive;
        return builder;
      }
      throw new Error("down");
    };
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
      { from: throwingFrom } as never
    );
    expect(scope.active).toBe(true);
    expect(scope.brandKey).toBeNull();
  });
});

const PAGES: BrandBookingPage[] = [
  { enabled: true, slug: "example", token: "tok-primary", brandName: null, isPrimary: true },
  { enabled: true, slug: "brand-y", token: "tok-y", brandName: "Brand Y", isPrimary: false },
  { enabled: true, slug: "brand-x", token: null, brandName: "brandx", isPrimary: false }
];
const BRANDY = { key: "brandy", displayName: "Brand Y" };

/** Swap through the production entry point with scripted booking pages. */
async function swap(
  text: string,
  pages: BrandBookingPage[],
  identity = BRANDY
): Promise<string> {
  const { db } = makeDb({
    booking_pages: [
      {
        data: pages.map((page) => ({
          enabled: page.enabled,
          slug: page.slug,
          token: page.token,
          brand_name: page.brandName,
          is_primary: page.isPrimary
        })),
        error: null
      }
    ]
  });
  return swapVoiceToolBookingLink(
    BIZ,
    text,
    { active: true, config: null, brandKey: identity.key, identity },
    db as never
  );
}

describe("booking link swap", () => {
  it("brandBookingPage matches display name or key, never the primary page", () => {
    expect(brandBookingPage(PAGES, BRANDY)?.slug).toBe("brand-y");
    expect(brandBookingPage(PAGES, { key: "brandx", displayName: "Brand X" })?.slug).toBe(
      "brand-x"
    );
    expect(
      brandBookingPage(
        [{ enabled: true, slug: "y", token: null, brandName: "Brand Y", isPrimary: true }],
        BRANDY
      )
    ).toBeNull();
    expect(brandBookingPage([], BRANDY)).toBeNull();
  });

  it("swaps slug and token primary links, preserving the meeting suffix", async () => {
    expect(
      await swap("Book: https://www.example.com/book/example/intro-call", PAGES)
    ).toBe("Book: https://www.example.com/book/brand-y/intro-call");
    expect(await swap("Book: /book/tok-primary.", PAGES)).toBe("Book: /book/brand-y.");
    expect(await swap("No link here", PAGES)).toBe("No link here");
    expect(await swap("Book: /book/other", PAGES)).toBe("Book: /book/other");
  });

  it("leaves text unchanged without a brand page, a primary page, or an enabled page", async () => {
    expect(await swap("/book/example", [PAGES[0]])).toBe("/book/example");
    expect(await swap("/book/example", [PAGES[1]])).toBe("/book/example");
    const disabled = PAGES.map((p) => (p.isPrimary ? p : { ...p, enabled: false }));
    expect(await swap("/book/example", disabled)).toBe("/book/example");
    const noRef = PAGES.map((p) => (p.isPrimary ? p : { ...p, slug: null, token: null }));
    expect(await swap("/book/example", noRef)).toBe("/book/example");
  });

  it("swapVoiceToolBookingLink gates on active, identity, and a link", async () => {
    const inactive = { active: false, config: null, brandKey: null, identity: null };
    const unresolved = { active: true, config: null, brandKey: null, identity: null };
    const resolved = {
      active: true,
      config: null,
      brandKey: "brandy",
      identity: BRANDY
    };
    expect(await swapVoiceToolBookingLink(BIZ, "/book/example", inactive)).toBe(
      "/book/example"
    );
    expect(await swapVoiceToolBookingLink(BIZ, "/book/example", unresolved)).toBe(
      "/book/example"
    );
    expect(await swapVoiceToolBookingLink(BIZ, "hello", resolved)).toBe("hello");

    const { db } = makeDb({
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
            { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
          ],
          error: null
        }
      ]
    });
    expect(
      await swapVoiceToolBookingLink(BIZ, "Book /book/example", resolved, db as never)
    ).toBe("Book /book/brand-y");
  });

  it("swapVoiceToolBookingLink survives booking page read failures", async () => {
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    const errored = makeDb({
      booking_pages: [{ data: null, error: { message: "boom" } }]
    });
    expect(
      await swapVoiceToolBookingLink(BIZ, "/book/example", resolved, errored.db as never)
    ).toBe("/book/example");
    const throwing = {
      from: () => {
        throw new Error("down");
      }
    };
    expect(
      await swapVoiceToolBookingLink(BIZ, "/book/example", resolved, throwing as never)
    ).toBe("/book/example");
  });

  it("brandBookingUrl builds the brand page URL with the meeting rule", async () => {
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    const { db } = makeDb({
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
            { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
          ],
          error: null
        }
      ],
      booking_meeting_types: [
        {
          data: [
            { slug: "intro", enabled: true, hidden: false, sort_order: 1, created_at: "2026-01-01" },
            { slug: "deep", enabled: true, hidden: false, sort_order: 2, created_at: "2026-01-02" }
          ],
          error: null
        }
      ]
    });
    expect(await brandBookingUrl(BIZ, resolved, db as never)).toContain("/book/brand-y/intro");
  });

  it("brandBookingUrl is null inactive, unresolved, pageless, or on read failure", async () => {
    expect(
      await brandBookingUrl(BIZ, { active: false, config: null, brandKey: null, identity: null })
    ).toBeNull();
    expect(
      await brandBookingUrl(BIZ, { active: true, config: null, brandKey: null, identity: null })
    ).toBeNull();
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    const pageless = makeDb({ booking_pages: [{ data: [], error: null }] });
    expect(await brandBookingUrl(BIZ, resolved, pageless.db as never)).toBeNull();
    const meetingsDown = makeDb({
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
          ],
          error: null
        }
      ],
      booking_meeting_types: [{ data: null, error: { message: "boom" } }]
    });
    expect(await brandBookingUrl(BIZ, resolved, meetingsDown.db as never)).toContain(
      "/book/brand-y"
    );
    const throwing = {
      from: () => {
        throw new Error("down");
      }
    };
    expect(await brandBookingUrl(BIZ, resolved, throwing as never)).toBeNull();
  });
});

describe("call-brand without an injected client", () => {
  it("client creation failure fails closed or leaves text unchanged", async () => {
    const scope = await resolveCallBrandScope({ businessId: BIZ, callerE164: CALLER });
    expect(scope).toEqual({ active: true, config: null, brandKey: null, identity: null });
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    expect(await swapVoiceToolBookingLink(BIZ, "/book/example", resolved)).toBe(
      "/book/example"
    );
    expect(await brandBookingUrl(BIZ, resolved)).toBeNull();
  });

  it("booking page rows with non-string fields map to null refs", async () => {
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    const { db } = makeDb({
      booking_pages: [
        {
          data: [
            { enabled: true, slug: 42, token: null, brand_name: null, is_primary: true },
            { enabled: true, slug: null, token: "tok-y", brand_name: "Brand Y", is_primary: false },
            { enabled: "yes", slug: "x", token: null, brand_name: 42, is_primary: "no" }
          ],
          error: null
        }
      ],
      booking_meeting_types: [{ data: [], error: null }]
    });
    expect(await brandBookingUrl(BIZ, resolved, db as never)).toContain("/book/tok-y");
  });

  it("a primary ref equal to the brand ref is not rewritten", async () => {
    const pages: BrandBookingPage[] = [
      { enabled: true, slug: "brand-y", token: null, brandName: null, isPrimary: true },
      { enabled: true, slug: "brand-y", token: null, brandName: "Brand Y", isPrimary: false }
    ];
    expect(await swap("/book/brand-y", pages)).toBe("/book/brand-y");
  });

  it("a meetings read throw still returns the page URL", async () => {
    const resolved = { active: true, config: null, brandKey: "brandy", identity: BRANDY };
    const pagesDb = makeDb({
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
          ],
          error: null
        }
      ]
    });
    const db = {
      from: (table: string) => {
        if (table === "booking_meeting_types") throw new Error("down");
        return pagesDb.db.from(table);
      }
    };
    expect(await brandBookingUrl(BIZ, resolved, db as never)).toContain("/book/brand-y");
  });
});

describe("resolveCallBrandScope malformed evidence rows", () => {
  it("missing session row and malformed contact fields degrade cleanly", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      voice_handoff_sessions: [
        noRow,
        { data: "not-a-list", error: null }
      ],
      contacts: [
        {
          data: {
            tags: "brandx-lead",
            lead_source: 42,
            customer_e164: "not-a-number",
            alias_e164s: "+15550002009"
          },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [{ brand: 42 }], error: null }]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callControlId: "call-1", callerE164: CALLER },
      db as never
    );
    expect(scope.active).toBe(true);
    expect(scope.brandKey).toBeNull();
  });
});

describe("resolveCallBrandScope lead source", () => {
  it("resolves from a string lead source naming the brand", async () => {
    const { db } = makeDb({
      businesses: [bizActive],
      contacts: [
        {
          data: { tags: [], lead_source: "Brand Y", customer_e164: CALLER, alias_e164s: [] },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [], error: null }],
      voice_handoff_sessions: [{ data: [], error: null }]
    });
    const scope = await resolveCallBrandScope(
      { businessId: BIZ, callerE164: CALLER },
      db as never
    );
    expect(scope.brandKey).toBe("brandy");
  });
});
