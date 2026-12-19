/**
 * Edge missed-call brand resolution (supabase/functions/_shared/
 * voice_brand.ts): session stamp first, then the inbound precedence,
 * plus the brand booking URL. Synthetic brands, +1555 numbers.
 */
import { describe, expect, it } from "vitest";
import { parseBrandConfig } from "../supabase/functions/_shared/brand_config";
import { resolveEdgeVoiceBrand } from "../supabase/functions/_shared/voice_brand";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CALLER = "+15550002001";
const CONFIG = parseBrandConfig({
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
});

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

const emptyList = { data: [], error: null };
const noRow = { data: null, error: null };
const brandPages = {
  data: [
    { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
    { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false }
  ],
  error: null
};

function args(over: Record<string, unknown> = {}) {
  return {
    businessId: BIZ,
    config: CONFIG,
    callerE164: CALLER,
    businessNumberE164: null,
    callControlId: "call-1",
    appOrigin: "https://www.example.com",
    ...over
  };
}

describe("resolveEdgeVoiceBrand", () => {
  it("null config resolves nothing and queries nothing", async () => {
    const { db, calls } = makeDb({});
    expect(await resolveEdgeVoiceBrand(db as never, args({ config: null }))).toBeNull();
    expect(calls).toEqual([]);
  });

  it("the session stamp wins over the DID and builds the brand booking URL", async () => {
    const { db } = makeDb({
      voice_handoff_sessions: [
        { data: { context: { brand: "brandy" } }, error: null }
      ],
      booking_pages: [brandPages]
    });
    const resolved = await resolveEdgeVoiceBrand(
      db as never,
      args({ businessNumberE164: "+15550001001" })
    );
    expect(resolved).toEqual({
      key: "brandy",
      displayName: "Brand Y",
      bookingUrl: "https://www.example.com/book/brand-y"
    });
  });

  it("an invalid stamp falls through to DID, then contact evidence", async () => {
    const did = makeDb({
      voice_handoff_sessions: [{ data: { context: { brand: "ghost" } }, error: null }, emptyList],
      contacts: [noRow],
      sms_rowboat_threads: [emptyList],
      booking_pages: [brandPages]
    });
    const byDid = await resolveEdgeVoiceBrand(
      did.db as never,
      args({ businessNumberE164: "+15550001002" })
    );
    expect(byDid?.key).toBe("brandy");

    const contact = makeDb({
      voice_handoff_sessions: [noRow, emptyList],
      contacts: [
        {
          data: { tags: ["brandx-lead"], lead_source: null, customer_e164: CALLER, alias_e164s: [] },
          error: null
        }
      ],
      sms_rowboat_threads: [emptyList],
      booking_pages: [emptyList]
    });
    const byContact = await resolveEdgeVoiceBrand(contact.db as never, args());
    expect(byContact?.key).toBe("brandx");
    expect(byContact?.bookingUrl).toBeNull();
  });

  it("an unstamped session re-resolves from its persisted called number", async () => {
    for (const [context, expected] of [
      [{ brand: null, business_number_e164: "+15550001002" }, "brandy"],
      [{ to_e164: "+15550001001" }, "brandx"]
    ] as const) {
      const { db } = makeDb({
        voice_handoff_sessions: [{ data: { context }, error: null }, emptyList],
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
        sms_rowboat_threads: [emptyList],
        booking_pages: [emptyList]
      });
      const resolved = await resolveEdgeVoiceBrand(db as never, args());
      expect(resolved?.key).toBe(expected);
    }
  });

  it("stored SMS brand beats prior call brand; prior is the last fallback", async () => {
    const sms = makeDb({
      voice_handoff_sessions: [
        noRow,
        { data: [{ context: { brand: "brandy" } }], error: null }
      ],
      contacts: [noRow],
      sms_rowboat_threads: [{ data: [{ brand: "brandx" }], error: null }],
      booking_pages: [emptyList]
    });
    expect((await resolveEdgeVoiceBrand(sms.db as never, args()))?.key).toBe("brandx");

    const prior = makeDb({
      voice_handoff_sessions: [
        noRow,
        { data: [{ context: { brand: "brandy" } }], error: null }
      ],
      contacts: [noRow],
      sms_rowboat_threads: [emptyList],
      booking_pages: [brandPages]
    });
    expect((await resolveEdgeVoiceBrand(prior.db as never, args()))?.key).toBe("brandy");
  });

  it("no evidence resolves null; read failures never throw", async () => {
    const none = makeDb({
      voice_handoff_sessions: [noRow, emptyList],
      contacts: [noRow],
      sms_rowboat_threads: [emptyList]
    });
    expect(await resolveEdgeVoiceBrand(none.db as never, args())).toBeNull();

    const errored = makeDb({
      voice_handoff_sessions: [
        { data: null, error: { message: "boom" } },
        { data: null, error: { message: "boom" } }
      ],
      contacts: [{ data: null, error: { message: "boom" } }],
      sms_rowboat_threads: [{ data: null, error: { message: "boom" } }]
    });
    expect(await resolveEdgeVoiceBrand(errored.db as never, args())).toBeNull();

    const throwing = {
      from: () => {
        throw new Error("down");
      }
    };
    expect(await resolveEdgeVoiceBrand(throwing as never, args())).toBeNull();
  });

  it("booking URL needs an origin and a non-primary enabled brand page", async () => {
    const stampY = [{ data: { context: { brand: "brandy" } }, error: null }];
    const noOrigin = makeDb({ voice_handoff_sessions: stampY });
    expect(
      (await resolveEdgeVoiceBrand(noOrigin.db as never, args({ appOrigin: null })))
        ?.bookingUrl
    ).toBeNull();

    const primaryOnly = makeDb({
      voice_handoff_sessions: stampY,
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: true }
          ],
          error: null
        }
      ]
    });
    expect(
      (await resolveEdgeVoiceBrand(primaryOnly.db as never, args()))?.bookingUrl
    ).toBeNull();

    const tokenRef = makeDb({
      voice_handoff_sessions: stampY,
      booking_pages: [
        {
          data: [
            { enabled: true, slug: null, token: "tok-y", brand_name: "brandy", is_primary: false }
          ],
          error: null
        }
      ]
    });
    expect(
      (await resolveEdgeVoiceBrand(tokenRef.db as never, args()))?.bookingUrl
    ).toBe("https://www.example.com/book/tok-y");

    const pagesDown = makeDb({
      voice_handoff_sessions: stampY,
      booking_pages: [{ data: null, error: { message: "boom" } }]
    });
    expect(
      (await resolveEdgeVoiceBrand(pagesDown.db as never, args()))?.bookingUrl
    ).toBeNull();
  });

  it("without a call id or caller, only the DID can resolve", async () => {
    const { db, calls } = makeDb({ booking_pages: [brandPages] });
    const resolved = await resolveEdgeVoiceBrand(
      db as never,
      args({
        callControlId: null,
        callerE164: null,
        businessNumberE164: "+15550001002"
      })
    );
    expect(resolved?.key).toBe("brandy");
    expect(calls).toEqual(["booking_pages"]);
  });
});

describe("resolveEdgeVoiceBrand malformed evidence rows", () => {
  it("non-array tags, non-string lead source, and bad numbers are ignored", async () => {
    const { db } = makeDb({
      voice_handoff_sessions: [noRow, { data: [{ context: { brand: " " } }, { context: { brand: "brandy" } }], error: null }],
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
      sms_rowboat_threads: [
        { data: [{ brand: 42 }, { brand: " " }, null], error: null }
      ],
      booking_pages: [emptyList]
    });
    expect((await resolveEdgeVoiceBrand(db as never, args()))?.key).toBe("brandy");
  });

  it("alias numbers join the stored-brand lookup", async () => {
    const { db } = makeDb({
      voice_handoff_sessions: [noRow, emptyList],
      contacts: [
        {
          data: {
            tags: [],
            lead_source: null,
            customer_e164: "+15550002009",
            alias_e164s: [CALLER, "junk", 42]
          },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [{ brand: "brandx" }], error: null }],
      booking_pages: [emptyList]
    });
    expect((await resolveEdgeVoiceBrand(db as never, args()))?.key).toBe("brandx");
  });

  it("booking page rows for other brands or with bad refs yield no URL", async () => {
    const stampY = [{ data: { context: { brand: "brandy" } }, error: null }];
    const other = makeDb({
      voice_handoff_sessions: stampY,
      booking_pages: [
        {
          data: [
            { enabled: true, slug: "brand-x", token: null, brand_name: "Brand X", is_primary: false },
            { enabled: true, slug: "z", token: null, brand_name: 42, is_primary: false },
            { enabled: true, slug: 42, token: 43, brand_name: "Brand Y", is_primary: false },
            null
          ],
          error: null
        }
      ]
    });
    expect(
      (await resolveEdgeVoiceBrand(other.db as never, args()))?.bookingUrl
    ).toBeNull();

    const throwing = {
      from: (table: string) => {
        if (table === "booking_pages") throw new Error("down");
        return makeDb({ voice_handoff_sessions: stampY }).db.from(table);
      }
    };
    expect(
      (await resolveEdgeVoiceBrand(throwing as never, args()))?.bookingUrl
    ).toBeNull();
  });

  it("empty brand list config resolves nothing", async () => {
    const { db, calls } = makeDb({});
    expect(
      await resolveEdgeVoiceBrand(db as never, args({ config: { brands: [] } }))
    ).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("resolveEdgeVoiceBrand lead source", () => {
  it("resolves from a string lead source naming the brand", async () => {
    const { db } = makeDb({
      voice_handoff_sessions: [noRow, emptyList],
      contacts: [
        {
          data: { tags: [], lead_source: "Brand Y", customer_e164: CALLER, alias_e164s: [] },
          error: null
        }
      ],
      sms_rowboat_threads: [emptyList],
      booking_pages: [emptyList]
    });
    expect((await resolveEdgeVoiceBrand(db as never, args()))?.key).toBe("brandy");
  });
});
