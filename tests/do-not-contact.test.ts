import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEAD_STOPPABLE_STATUSES } from "@/lib/customer-tools/cancel-lead-runs";
import {
  DO_NOT_CONTACT_NEUTRAL_ACK,
  DO_NOT_CONTACT_STOPPABLE_STATUSES,
  DO_NOT_CONTACT_SYSTEM_INSTRUCTION,
  INBOUND_INTENT_REVIEW_KIND,
  applyDoNotContact,
  clampForDoNotContact,
  clearDoNotContact,
  clipQuote,
  ensureStopIsDoNotContact,
  insertDashboardNotice,
  insertInboundIntentNotice,
  isContactDoNotContact,
  isDialableE164,
  matchesExplicitStopRequest,
  matchSpokenOptOut,
  parseDoNotContactDecision,
  postDoNotContactReview,
  postDoNotContactReviewWithRetry,
  readDoNotContactFlag,
  resolveInboundIntent,
  stopReplyText
} from "../supabase/functions/_shared/do_not_contact";
import {
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../supabase/functions/_shared/sms_prompt_lines";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+13025659889";
const ROOT = join(__dirname, "..");

type DbResult = { data: unknown; error: { message: string; code?: string } | null };
type Call = { table: string; op: string; payload?: unknown; or?: string; limit?: number };

function client(results: DbResult[]) {
  const calls: Call[] = [];
  let i = 0;
  return {
    calls,
    from(table: string) {
      let op = "select";
      let payload: unknown;
      let orFilter: string | undefined;
      let limitTo: number | undefined;
      const b: Record<string, unknown> = {};
      const self = () => b;
      b.select = self;
      b.eq = self;
      b.is = self;
      b.in = self;
      b.lt = self;
      b.gte = self;
      b.order = self;
      b.limit = (n: number) => {
        limitTo = n;
        return b;
      };
      b.update = (value: unknown) => {
        op = "update";
        payload = value;
        return b;
      };
      b.insert = (value: unknown) => {
        op = "insert";
        payload = value;
        return b;
      };
      b.or = (value: string) => {
        orFilter = value;
        return b;
      };
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const result = results[i++] ?? {
          data: null,
          error: { message: `unscripted ${table} ${op}` }
        };
        calls.push({ table, op, payload, or: orFilter, limit: limitTo });
        return Promise.resolve(result).then(resolve, reject);
      };
      return b;
    }
  };
}

const ok = (data: unknown): DbResult => ({ data, error: null });
const bad = (message: string, code?: string): DbResult => ({
  data: null,
  error: { message, code }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseDoNotContactDecision", () => {
  it("accepts a real yes only when the quote is the customer's words", () => {
    expect(
      parseDoNotContactDecision(
        '```json\n{"do_not_contact": true, "quote": "Please stop   calling me"}\n```'
      )
    ).toEqual({ doNotContact: true, quote: "Please stop calling me" });
  });

  it("refuses a yes with no excerpt, a pause, and junk", () => {
    expect(parseDoNotContactDecision('{"do_not_contact": true, "quote": "   "}')).toEqual({
      doNotContact: false,
      quote: null
    });
    expect(parseDoNotContactDecision('{"do_not_contact": true}')).toEqual({
      doNotContact: false,
      quote: null
    });
    expect(parseDoNotContactDecision('{"do_not_contact": false, "quote": "stop"}')).toEqual({
      doNotContact: false,
      quote: null
    });
    expect(parseDoNotContactDecision("not json")).toEqual({ doNotContact: false, quote: null });
    expect(parseDoNotContactDecision("{")).toEqual({ doNotContact: false, quote: null });
    expect(parseDoNotContactDecision('{"do_not_contact": true, "quote":')).toEqual({
      doNotContact: false,
      quote: null
    });
    expect(parseDoNotContactDecision("{not json}")).toEqual({
      doNotContact: false,
      quote: null
    });
    expect(
      parseDoNotContactDecision('[{"do_not_contact": true, "quote": "stop calling"}]')
    ).toEqual({ doNotContact: false, quote: null });
    expect(parseDoNotContactDecision('{"do_not_contact": true, "quote": 4}')).toEqual({
      doNotContact: false,
      quote: null
    });
  });

  it("tells the model which pauses are not a stop request", () => {
    expect(DO_NOT_CONTACT_SYSTEM_INSTRUCTION).toContain("stop, I'll call you back");
    expect(DO_NOT_CONTACT_SYSTEM_INSTRUCTION).toContain("call me later");
    expect(DO_NOT_CONTACT_SYSTEM_INSTRUCTION).toContain(NO_EM_DASH_PROMPT_LINE);
    expect(DO_NOT_CONTACT_SYSTEM_INSTRUCTION).toContain(US_SPELLING_PROMPT_LINE);
  });
});

describe("clip and clamp", () => {
  it("clips a long quote and keeps the tail of a long transcript", () => {
    expect(clipQuote("  stop   calling  ")).toBe("stop calling");
    const long = "a".repeat(200);
    expect(clipQuote(long).endsWith("...")).toBe(true);
    expect(clipQuote(long).length).toBeLessThanOrEqual(160);
    expect(clampForDoNotContact("short")).toBe("short");
    const huge = "h".repeat(20) + "t".repeat(20_000);
    const clamped = clampForDoNotContact(huge, 100);
    expect(clamped).toContain("[... omitted ...]");
    expect(clamped.endsWith("t")).toBe(true);
  });
});

describe("isContactDoNotContact and readDoNotContactFlag", () => {
  it("matches a flagged number and ignores anything that is not a phone", async () => {
    expect(isDialableE164("nope")).toBe(false);
    const none = client([]);
    await expect(isContactDoNotContact(none, BIZ, "stop")).resolves.toBe(false);
    expect(none.calls).toHaveLength(0);

    const yes = client([
      ok([{ do_not_contact: false }, { do_not_contact: true }])
    ]);
    await expect(isContactDoNotContact(yes, BIZ, PHONE)).resolves.toBe(true);
    expect(yes.calls[0]?.limit).toBeGreaterThan(1);

    const no = client([ok([{ do_not_contact: false }])]);
    await expect(isContactDoNotContact(no, BIZ, PHONE)).resolves.toBe(false);

    const weird = client([ok({ do_not_contact: true })]);
    await expect(isContactDoNotContact(weird, BIZ, PHONE)).resolves.toBe(false);

    const down = client([bad("db down")]);
    await expect(isContactDoNotContact(down, BIZ, PHONE)).rejects.toThrow(
      /do_not_contact lookup: db down/
    );
  });

  it("returns the flag for the contact page and hides it when the read fails", async () => {
    expect(await readDoNotContactFlag(client([]), BIZ, "x")).toBeNull();
    expect(
      await readDoNotContactFlag(client([bad("nope")]), BIZ, PHONE)
    ).toBeNull();
    expect(await readDoNotContactFlag(client([ok([])]), BIZ, PHONE)).toBeNull();
    const threw = {
      from() {
        throw new Error("socket");
      }
    };
    expect(await readDoNotContactFlag(threw, BIZ, PHONE)).toBeNull();
    expect(
      await readDoNotContactFlag(
        client([
          ok([
            {
              do_not_contact: true,
              do_not_contact_at: "2026-10-11T16:43:00.000Z",
              do_not_contact_reason: "asked not to be contacted",
              do_not_contact_quote: "Please stop calling me",
              do_not_contact_source: "voice_call",
              do_not_contact_source_id: "call-1"
            }
          ])
        ]),
        BIZ,
        PHONE
      )
    ).toEqual({
      at: "2026-10-11T16:43:00.000Z",
      reason: "asked not to be contacted",
      quote: "Please stop calling me",
      source: "voice_call",
      sourceId: "call-1"
    });
    expect(
      await readDoNotContactFlag(
        client([
          ok([
            {
              do_not_contact: false,
              do_not_contact_quote: "still calling"
            },
            {
              do_not_contact: true,
              do_not_contact_at: "2026-10-11T16:43:00.000Z",
              do_not_contact_reason: "asked not to be contacted",
              do_not_contact_quote: "Please stop calling me",
              do_not_contact_source: "voice_call",
              do_not_contact_source_id: "call-flagged"
            }
          ])
        ]),
        BIZ,
        PHONE
      )
    ).toMatchObject({ quote: "Please stop calling me", sourceId: "call-flagged" });
    expect(
      await readDoNotContactFlag(
        client([
          ok([
            {
              do_not_contact: true,
              do_not_contact_at: 5,
              do_not_contact_reason: "  ",
              do_not_contact_quote: "",
              do_not_contact_source: null,
              do_not_contact_source_id: null
            }
          ])
        ]),
        BIZ,
        PHONE
      )
    ).toEqual({ at: null, reason: null, quote: null, source: null, sourceId: null });
  });
});

describe("applyDoNotContact", () => {
  const contact = {
    id: "c1",
    customer_e164: PHONE,
    alias_e164s: ["+13025550111", 4],
    display_name: "Jaki John",
    do_not_contact: false
  };

  it("rejects a bad phone before any write", async () => {
    const db = client([]);
    await expect(
      applyDoNotContact(db, {
        businessId: BIZ,
        phoneE164: "nope",
        source: "sms",
        sourceId: "j1",
        quote: "stop",
        reason: "asked"
      })
    ).resolves.toEqual({ ok: false, reason: "bad_phone" });
    expect(db.calls).toHaveLength(0);
  });

  it("flags a new contact, cancels the run, the text, and the outreach", async () => {
    const db = client([
      ok([]),
      ok([{ id: "c-new" }]),
      ok([
        {
          id: "run-1",
          status: "awaiting_call",
          context: { trigger: { from: PHONE } },
          revision: 2,
          flow_id: "flow-1"
        },
        {
          id: "run-2",
          status: "queued",
          context: null,
          revision: 1,
          flow_id: "flow-1"
        },
        { id: "skip-me", status: "queued", context: {}, revision: "nope", flow_id: "flow-1" },
        { id: "run-3", status: null, context: "nope", revision: 3, flow_id: null },
        { id: "run-4", status: "queued", context: {}, revision: 4, flow_id: "missing" }
      ]),
      ok([{ id: "flow-1", name: "Follow up" }, { id: "blank", name: "  " }]),
      ok([{ id: "run-1" }]),
      ok([]),
      ok([{ id: "run-3" }]),
      ok([{ id: "run-4" }]),
      ok([{ id: "sms-1" }]),
      ok([{ id: "p1" }]),
      ok([{ id: "p2" }])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: `  ${PHONE}  `,
      source: "voice_call",
      sourceId: "call-1",
      quote: "Please stop fucking calling me",
      reason: "asked not to be contacted",
      nowIso: "2026-10-11T20:43:00.000Z"
    });
    expect(result).toMatchObject({
      ok: true,
      already: false,
      phoneE164: PHONE,
      displayName: null,
      contactId: "c-new",
      canceledRuns: 3,
      stoppedFlowNames: ["Follow up"],
      runsSweepComplete: true,
      canceledScheduled: 1,
      unsubscribedProspects: 2
    });
    const cancel = db.calls.find((c) => c.table === "ai_flow_runs" && c.op === "update");
    expect(cancel?.payload).toMatchObject({
      status: "canceled",
      context: {
        trigger: { from: PHONE },
        canceled: { by: "do_not_contact", from_status: "awaiting_call" }
      }
    });
    expect(db.calls.some((c) => c.table === "contacts" && c.op === "insert")).toBe(true);
  });

  it("updates an existing flag and does not notify-worthy already when it was set", async () => {
    const db = client([
      ok([{ ...contact, do_not_contact: true }]),
      ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "job-1",
      quote: "remove me",
      reason: "asked not to be contacted"
    });
    expect(result).toMatchObject({
      ok: true,
      already: true,
      displayName: "Jaki John",
      contactId: "c1",
      canceledRuns: 0
    });
    expect(db.calls[1]).toMatchObject({ table: "contacts", op: "update" });
  });

  it("flags the contact that already asked to stop when the number matches two rows", async () => {
    const db = client([
      ok([
        {
          id: "c-open",
          customer_e164: PHONE,
          alias_e164s: [],
          display_name: null,
          do_not_contact: false
        },
        {
          id: "c-flagged",
          customer_e164: "+13025550111",
          alias_e164s: [PHONE],
          display_name: "Jaki John",
          do_not_contact: true
        }
      ]),
      ok([{ id: "c-flagged" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "job-1",
      quote: "stop calling",
      reason: "asked not to be contacted"
    });
    expect(result).toMatchObject({
      ok: true,
      already: true,
      contactId: "c-flagged",
      displayName: "Jaki John"
    });
  });

  it("retries the insert when another writer created the row first", async () => {
    const db = client([
      ok(null),
      bad("duplicate", "23505"),
      ok([contact]),
      ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms_stop",
      sourceId: "evt",
      quote: "STOP",
      reason: "texted STOP"
    });
    expect(result).toMatchObject({ ok: true, contactId: "c1", displayName: "Jaki John" });
  });

  it("cancels nothing when the flag cannot be written", async () => {
    const cases: DbResult[][] = [
      [ok([contact]), bad("write")],
      [ok([contact]), ok([])],
      [ok([]), bad("nope", "42501")],
      [ok([]), ok([])],
      [ok([]), bad("duplicate", "23505"), ok([])]
    ];
    for (const script of cases) {
      const db = client(script);
      await expect(
        applyDoNotContact(db, {
          businessId: BIZ,
          phoneE164: PHONE,
          source: "sms",
          sourceId: "j",
          quote: "stop",
          reason: "asked"
        })
      ).resolves.toEqual({ ok: false, reason: "flag_write_failed" });
      expect(db.calls.some((c) => c.table === "ai_flow_runs")).toBe(false);
    }
  });

  it("reports partial failures and still returns the flag", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = client([
      ok([contact]),
      ok([{ id: "c1" }]),
      bad("runs"),
      bad("sms"),
      bad("prospects"),
      bad("phones")
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "j",
      quote: "stop",
      reason: "asked"
    });
    expect(result).toMatchObject({
      ok: true,
      runsSweepComplete: false,
      scheduledSweepComplete: false,
      prospectsSweepComplete: false,
      canceledRuns: 0
    });
  });

  it("keeps going when a run cancel or the flow name lookup fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = client([
      ok([{ ...contact, display_name: null, alias_e164s: "nope", customer_e164: null }]),
      ok([{ id: "c1" }]),
      ok([
        {
          id: "run-1",
          status: null,
          context: { vars: {} },
          revision: 1,
          flow_id: "flow-1"
        }
      ]),
      bad("names"),
      bad("cancel")
    ]);
    const failed = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "j",
      quote: "stop",
      reason: "asked"
    });
    expect(failed).toMatchObject({ ok: true, runsSweepComplete: false, canceledRuns: 0 });

    const raced = client([
      ok([contact]),
      ok([{ id: "c1" }]),
      ok([
        { id: "run-1", status: "queued", context: {}, revision: 1, flow_id: null }
      ]),
      ok([])
    ]);
    const lost = await applyDoNotContact(raced, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "j",
      quote: "stop",
      reason: "asked"
    });
    expect(lost).toMatchObject({ ok: true, canceledRuns: 0, stoppedFlowNames: [] });
  });

  it("throws when the contact lookup itself fails", async () => {
    const db = client([bad("down")]);
    await expect(
      applyDoNotContact(db, {
        businessId: BIZ,
        phoneE164: PHONE,
        source: "sms",
        sourceId: "j",
        quote: "stop",
        reason: "asked"
      })
    ).rejects.toThrow(/contact lookup/);
  });
});

describe("clearDoNotContact", () => {
  it("clears the flag and does not touch runs", async () => {
    const db = client([ok([{ id: "c1" }])]);
    await expect(clearDoNotContact(db, BIZ, PHONE, "2026-10-12T00:00:00.000Z")).resolves.toEqual({
      ok: true,
      cleared: true
    });
    expect(db.calls).toEqual([
      expect.objectContaining({
        table: "contacts",
        op: "update",
        payload: expect.objectContaining({ do_not_contact: false, do_not_contact_quote: null })
      })
    ]);
    expect(db.calls.some((c) => c.table === "ai_flow_runs")).toBe(false);
  });

  it("reports a bad phone, a failed write, and a contact who was not flagged", async () => {
    expect((await clearDoNotContact(client([]), BIZ, "nope")).ok).toBe(false);
    const down = client([bad("no")]);
    await expect(clearDoNotContact(down, BIZ, PHONE)).resolves.toEqual({
      ok: false,
      reason: "clear_failed"
    });
    await expect(clearDoNotContact(client([ok([])]), BIZ, PHONE)).resolves.toEqual({
      ok: true,
      cleared: false
    });
  });
});

describe("postDoNotContactReview and STOP", () => {
  const body = { source: "sms", businessId: BIZ, phoneE164: PHONE, message: "stop calling", sourceId: "j" };

  it("posts to the Next route and reads the flag", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { flagged: true } })
    );
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example/",
        bearer: "secret",
        body,
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("flagged");
    const sent = fetchFn.mock.calls[0]?.[1];
    expect(sent?.signal).toBeInstanceOf(AbortSignal);
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(
      "https://app.example/api/internal/do-not-contact"
    );

    const clear = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, data: {} })
    }));
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        body,
        fetchFn: clear as unknown as typeof fetch
      })
    ).resolves.toBe("clear");

    const realFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, data: { flagged: false } })
    } as Response);
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "secret",
        body
      })
    ).resolves.toBe("clear");
    expect(String(realFetch.mock.calls[0][0])).toBe(
      "https://app.example/api/internal/do-not-contact"
    );
  });

  it("surfaces the intent verdicts instead of a generic clear (Daniel)", async () => {
    // The review route settles the intent first: wants_human, not_now, and
    // no_reply are decisions, not failures, and needs_review (terminal
    // false) must never fall through to a local opt-out apply.
    for (const [reason, terminal, expected] of [
      ["wants_human", true, "wants_human"],
      ["not_now", true, "not_now"],
      ["no_reply", true, "no_reply"],
      ["needs_review", false, "needs_review"]
    ] as const) {
      const fetchFn = vi.fn(async () =>
        Response.json({ ok: true, data: { flagged: false, terminal, reason } })
      );
      await expect(
        postDoNotContactReview({
          platformBaseUrl: "https://app.example",
          bearer: "s",
          body,
          fetchFn: fetchFn as unknown as typeof fetch
        })
      ).resolves.toBe(expected);
    }
  });

  it("returns clear when the route settles a text without flagging it", async () => {
    // A 200 with flagged false and terminal true is a real "not a stop"
    // when the reason is not one of the intent verdicts: the contact was
    // reviewed and cleared, so the caller must not apply locally.
    const fetchFn = vi.fn(async () =>
      Response.json({ ok: true, data: { flagged: false, terminal: true, reason: "not_a_match" } })
    );
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("clear");
  });

  it("skips without a destination and fails when the route is down", async () => {
    await expect(
      postDoNotContactReview({ platformBaseUrl: "", bearer: "s", body })
    ).resolves.toBe("skipped");
    await expect(
      postDoNotContactReview({ platformBaseUrl: "https://app.example", bearer: "", body })
    ).resolves.toBe("skipped");
    const notOk = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: notOk as unknown as typeof fetch
      })
    ).resolves.toBe("failed");
    const badJson = vi.fn(async () => ({ ok: true, json: async () => ({ ok: false }) }));
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: badJson as unknown as typeof fetch
      })
    ).resolves.toBe("failed");
    const retryable = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        data: { flagged: false, terminal: false, reason: "model_failed" }
      })
    }));
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: retryable as unknown as typeof fetch
      })
    ).resolves.toBe("failed");
    const thrown = vi.fn(async () => {
      throw new Error("network");
    });
    await expect(
      postDoNotContactReview({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: thrown as unknown as typeof fetch
      })
    ).resolves.toBe("failed");
  });

  function localDb(contactName: string | null, notice: DbResult = ok([])) {
    return client([
      ok(
        contactName === null
          ? []
          : [
              {
                id: "c1",
                customer_e164: PHONE,
                alias_e164s: [],
                display_name: contactName,
                do_not_contact: false
              }
            ]
      ),
      contactName === null ? ok([{ id: "c-new" }]) : ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([]),
      notice
    ]);
  }

  it("trusts a remote flag and applies locally when the route did not", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { flagged: true } })
    );
    const db = client([]);
    await expect(
      ensureStopIsDoNotContact({
        client: db,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP",
        fetchFn
      })
    ).resolves.toBe("remote");
    expect(db.calls).toHaveLength(0);

    const missed = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { flagged: false, reason: "flag_write_failed" } })
    );
    const local = localDb("Jaki John");
    await expect(
      ensureStopIsDoNotContact({
        client: local,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP",
        fetchFn: missed
      })
    ).resolves.toBe("local");
    expect(local.calls.some((c) => c.table === "notifications" && c.op === "insert")).toBe(true);
  });

  it("sets the flag locally and leaves a dashboard row when the route is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchFn = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    const db = localDb("Jaki John");
    await expect(
      ensureStopIsDoNotContact({
        client: db,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("local");
    expect(db.calls.some((c) => c.table === "notifications" && c.op === "insert")).toBe(true);
    const notice = db.calls.find((c) => c.table === "notifications");
    expect(notice?.payload).toMatchObject({
      kind: "do_not_contact",
      summary: expect.stringContaining("Jaki John")
    });

    const unnamed = localDb(null, bad("notice"));
    await expect(
      ensureStopIsDoNotContact({
        client: unnamed,
        platformBaseUrl: "",
        bearer: "",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP"
      })
    ).resolves.toBe("local");
  });

  it("does not notify again when the contact was already flagged", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("down");
    });
    const db = client([
      ok([
        {
          id: "c1",
          customer_e164: PHONE,
          alias_e164s: [],
          display_name: "  ",
          do_not_contact: true
        }
      ]),
      ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    await expect(
      ensureStopIsDoNotContact({
        client: db,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("local");
    expect(db.calls.some((c) => c.table === "notifications")).toBe(false);
  });

  it("reports local_failed when the flag cannot be written or the lookup throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchFn = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    await expect(
      ensureStopIsDoNotContact({
        client: client([]),
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: "nope",
        sourceId: "evt",
        keyword: "STOP",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("local_failed");

    const throwing = {
      from() {
        throw new Error("down");
      }
    };
    await expect(
      ensureStopIsDoNotContact({
        client: throwing,
        platformBaseUrl: "",
        bearer: "",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP"
      })
    ).resolves.toBe("local_failed");

    const stringThrow = {
      from() {
        throw "down";
      }
    };
    await expect(
      ensureStopIsDoNotContact({
        client: stringThrow,
        platformBaseUrl: "",
        bearer: "",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "STOP"
      })
    ).resolves.toBe("local_failed");
  });

  it("returns not_a_stop when the route settles wants_human, and when the route is down on a human-preference text (Daniel)", async () => {
    const wantsHuman = vi.fn<typeof fetch>(async () =>
      Response.json({
        ok: true,
        data: { flagged: false, terminal: true, reason: "wants_human" }
      })
    );
    const db = client([]);
    await expect(
      ensureStopIsDoNotContact({
        client: db,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword:
          "Good morning Amy yeah you can call anytime. I really don't care but I'm not gonna talk to AI. Call me as a real person or don't call me at all.",
        fetchFn: wantsHuman
      })
    ).resolves.toBe("not_a_stop");
    expect(db.calls).toHaveLength(0);

    // The route is down and no verdict exists: a text that mentions a
    // real person is never opted out on a regex hit alone.
    const down = vi.fn(async () => {
      throw new Error("down");
    });
    const db2 = client([]);
    await expect(
      ensureStopIsDoNotContact({
        client: db2,
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        fromE164: PHONE,
        sourceId: "evt",
        keyword: "Call me as a real person or don't call me at all.",
        fetchFn: down as unknown as typeof fetch
      })
    ).resolves.toBe("not_a_stop");
    expect(db2.calls).toHaveLength(0);
  });
});

describe("resolveInboundIntent", () => {
  it("reads the decided action, so needs_review survives the route's intent mapping", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        ok: true,
        data: {
          intent: "other",
          action: "needs_review",
          confidence: 0,
          quote: "Call me as a real person",
          source: "route"
        }
      })
    );
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "Call me as a real person",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toEqual({
      intent: "needs_review",
      confidence: 0,
      quote: "Call me as a real person",
      source: "route"
    });
    expect(fetchFn).toHaveBeenCalledWith(
      "https://app.example/api/internal/inbound-intent",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("returns null when the fetch itself throws", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "Call me as a real person",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBeNull();
  });

  it("falls back to the intent field and returns null on a missing or nonsense verdict", async () => {
    const optOut = vi.fn(async () =>
      Response.json({
        ok: true,
        data: { intent: "opt_out", confidence: 1, quote: "Stop.", source: "fast_path" }
      })
    );
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "Stop.",
        fetchFn: optOut as unknown as typeof fetch
      })
    ).resolves.toEqual({
      intent: "opt_out",
      confidence: 1,
      quote: "Stop.",
      source: "fast_path"
    });

    await expect(
      resolveInboundIntent({ platformBaseUrl: "", bearer: "s", businessId: BIZ, text: "hi" })
    ).resolves.toBeNull();
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "",
        businessId: BIZ,
        text: "hi"
      })
    ).resolves.toBeNull();
    const notOk = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "hi",
        fetchFn: notOk as unknown as typeof fetch
      })
    ).resolves.toBeNull();
    const bogus = vi.fn(async () =>
      Response.json({ ok: true, data: { intent: "bogus", action: "bogus" } })
    );
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "hi",
        fetchFn: bogus as unknown as typeof fetch
      })
    ).resolves.toBeNull();
  });

  it("writes the intent review dashboard row without saying the contact opted out", async () => {
    const db = client([ok([])]);
    await insertInboundIntentNotice({
      client: db,
      businessId: BIZ,
      phoneE164: PHONE,
      contactName: "Daniel P Milton",
      quote: "Call me as a real person",
      summary: "Daniel P Milton wants to talk to a real person, not the AI: 'Call me as a real person'",
      intent: "wants_human",
      sourceId: "evt-1"
    });
    const notice = db.calls.find((c) => c.table === "notifications");
    expect(notice?.op).toBe("insert");
    expect(notice?.payload).toMatchObject({
      business_id: BIZ,
      kind: INBOUND_INTENT_REVIEW_KIND,
      summary: expect.stringContaining("wants to talk to a real person")
    });
    expect(JSON.stringify(notice?.payload)).not.toContain("asked not to be contacted");
  });

  it("writes the stop dashboard notice, defaulting the source to sms_stop (3p-)", async () => {
    // The flow opt-out routes through this helper, so the owner sees the
    // stop in the dashboard the same way the webhook stop path shows it.
    const db = client([ok([])]);
    await insertDashboardNotice(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      contactName: "Jaki",
      quote: "stop texting me",
      summary: "Jaki asked not to be contacted (stop texting me)",
      stoppedFlowNames: ["Follow up"]
    });
    const notice = db.calls.find((c) => c.table === "notifications");
    expect(notice?.op).toBe("insert");
    expect(notice?.payload).toMatchObject({
      business_id: BIZ,
      delivery_channel: "dashboard",
      status: "sent",
      kind: "do_not_contact",
      summary: "Jaki asked not to be contacted (stop texting me)"
    });
    expect(notice?.payload).toMatchObject({
      payload: expect.objectContaining({ source: "sms_stop" })
    });

    const flowDb = client([ok([])]);
    await insertDashboardNotice(flowDb, {
      businessId: BIZ,
      phoneE164: PHONE,
      contactName: null,
      quote: "stop",
      summary: "+13025659889 asked not to be contacted (stop)",
      stoppedFlowNames: [],
      source: "sms"
    });
    const flowNotice = flowDb.calls.find((c) => c.table === "notifications");
    expect(flowNotice?.payload).toMatchObject({
      payload: expect.objectContaining({ source: "sms" })
    });
  });

  it("passes sourceId through and defaults missing verdict fields", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        ok: true,
        data: { action: "opt_out" }
      })
    );
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "Stop.",
        sourceId: "evt-9",
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toEqual({
      intent: "opt_out",
      confidence: 0,
      quote: null,
      source: "route"
    });
    expect(fetchFn).toHaveBeenCalledWith(
      "https://app.example/api/internal/inbound-intent",
      expect.objectContaining({ body: expect.stringContaining('"sourceId":"evt-9"') })
    );
  });

  it("returns null on a failed verdict payload or a non-string verdict", async () => {
    const notOkJson = vi.fn(async () => Response.json({ ok: false }));
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "hi",
        fetchFn: notOkJson as unknown as typeof fetch
      })
    ).resolves.toBeNull();
    const nonString = vi.fn(async () => Response.json({ ok: true, data: { intent: 5 } }));
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "hi",
        fetchFn: nonString as unknown as typeof fetch
      })
    ).resolves.toBeNull();
  });

  it("falls back to the global fetch when no fetchFn is given", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    await expect(
      resolveInboundIntent({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        businessId: BIZ,
        text: "hi"
      })
    ).resolves.toBeNull();
  });

  it("logs a failed intent review dashboard insert instead of throwing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = client([]);
    await insertInboundIntentNotice({
      client: db,
      businessId: BIZ,
      phoneE164: PHONE,
      contactName: "Daniel P Milton",
      quote: "Call me as a real person",
      summary: "Daniel P Milton wants to talk to a real person, not the AI",
      intent: "wants_human",
      sourceId: "evt-1"
    });
    expect(errorSpy).toHaveBeenCalledWith(
      "inbound intent dashboard notice",
      expect.stringContaining("unscripted")
    );
  });
});

describe("matchesExplicitStopRequest", () => {
  it("flags Susan Nelson's Nov 4 text", () => {
    expect(matchesExplicitStopRequest("I don't need a realtor. Please stop now.")).toBe(true);
  });

  it("flags Gina Consul's exact text, period included", () => {
    // BA Fitness, Nov 12 2026. The model answered in her voice and no
    // opt-out row was written. The period must not knock the match out.
    expect(matchesExplicitStopRequest("Stop texting me.")).toBe(true);
  });

  it("flags the explicit stop family", () => {
    expect(matchesExplicitStopRequest("Please stop texting me")).toBe(true);
    expect(matchesExplicitStopRequest("Stop calling my number")).toBe(true);
    expect(matchesExplicitStopRequest("Do not contact me again")).toBe(true);
    expect(matchesExplicitStopRequest("Don't text me anymore, remove me")).toBe(true);
    expect(matchesExplicitStopRequest("Take me off your list")).toBe(true);
    expect(matchesExplicitStopRequest("Never call me again")).toBe(true);
    expect(matchesExplicitStopRequest("Leave me alone")).toBe(true);
    expect(matchesExplicitStopRequest("No more texts please")).toBe(true);
  });

  it("treats a curly apostrophe like a straight one", () => {
    expect(matchesExplicitStopRequest("Don\u2019t stop calling, I need the update")).toBe(false);
    expect(matchesExplicitStopRequest("Don\u2019t text me again")).toBe(true);
  });

  it("does not flag a channel preference or a waitlist removal", () => {
    expect(matchesExplicitStopRequest("don't call me, just text me")).toBe(false);
    expect(matchesExplicitStopRequest("text me instead")).toBe(false);
    expect(matchesExplicitStopRequest("take me off the Tuesday waitlist")).toBe(false);
    expect(matchesExplicitStopRequest("Take me off your list")).toBe(true);
    expect(matchesExplicitStopRequest("Please remove me from your list")).toBe(true);
  });

  it("leaves class, session, and reminder wording to the classifier", () => {
    expect(matchesExplicitStopRequest("take me off tomorrow's 6am class")).toBe(false);
    expect(matchesExplicitStopRequest("remove me from the Thursday session")).toBe(false);
    expect(matchesExplicitStopRequest("please stop the reminders for the 3pm class")).toBe(false);
    // Dec 4 brief: a bare "please stop" with nothing after it is an opt
    // out through the shared fast path (Hannah / Margarita), while the
    // same words with an object above still go to the classifier.
    expect(matchesExplicitStopRequest("please stop")).toBe(true);
    expect(matchesExplicitStopRequest("stop sending")).toBe(false);
    expect(matchesExplicitStopRequest("stop sending me texts")).toBe(true);
  });

  it("does not flag deferrals or benign uses of stop", () => {
    expect(matchesExplicitStopRequest("stop, I'll call you back")).toBe(false);
    expect(matchesExplicitStopRequest("Stop by the office tomorrow")).toBe(false);
    expect(matchesExplicitStopRequest("Don't stop calling, I need the update")).toBe(false);
    expect(matchesExplicitStopRequest("call me later please")).toBe(false);
    expect(matchesExplicitStopRequest("hold on, stop texting me later")).toBe(false);
    expect(matchesExplicitStopRequest("I'm busy right now")).toBe(false);
    expect(matchesExplicitStopRequest("")).toBe(false);
    expect(matchesExplicitStopRequest("   ")).toBe(false);
  });

  it("does not flag negated stop phrases", () => {
    // Bugbot (PR #2436, "Negated stop phrases flag as opt-out"): "never
    // stop calling", "won't stop calling", and "don't ever stop calling"
    // are engagement, not opt-outs; the "stop calling" inside them used
    // to match the explicit-stop list.
    expect(matchesExplicitStopRequest("Never stop calling, I love the updates")).toBe(false);
    expect(matchesExplicitStopRequest("Won't stop calling, keep them coming")).toBe(false);
    expect(matchesExplicitStopRequest("Don't ever stop calling me")).toBe(false);
    expect(matchesExplicitStopRequest("Do not ever stop calling me")).toBe(false);
    expect(matchesExplicitStopRequest("I will not stop calling, this is helpful")).toBe(false);
  });

  it("flags a real stop later in a mixed message", () => {
    // Bugbot follow-up (PR #2436, thread c7A-Eg6): the negated-stop deny
    // used to match a negator before any "stop" and reject the whole
    // text, so a real opt-out later in the same message was missed. The
    // deny now only covers the stop phrase that is itself negated.
    expect(
      matchesExplicitStopRequest("I never stop getting these calls. Please stop calling me.")
    ).toBe(true);
    expect(
      matchesExplicitStopRequest("I cannot stop thinking about it, but please stop texting me.")
    ).toBe(true);
    // A bare "don't stop" with no channel word is not a stop phrase, so
    // it no longer vetoes a separate real stop later in the message.
    expect(matchesExplicitStopRequest("Don't stop. Please stop calling me.")).toBe(true);
    // The negated phrase alone is still engagement, not an opt-out.
    expect(matchesExplicitStopRequest("Never stop calling, I love the updates")).toBe(false);
  });
});

describe("matchSpokenOptOut", () => {
  it("flags the explicit stop family on a call and quotes the caller line", () => {
    expect(matchSpokenOptOut("Please take me off your list")).toEqual({
      matched: true,
      quote: "Please take me off your list"
    });
    expect(matchSpokenOptOut("Remove me from your list")).toEqual({
      matched: true,
      quote: "Remove me from your list"
    });
    expect(matchSpokenOptOut("Stop calling")).toEqual({
      matched: true,
      quote: "Stop calling"
    });
    expect(matchSpokenOptOut("Never call me again")).toEqual({
      matched: true,
      quote: "Never call me again"
    });
    expect(matchSpokenOptOut("Leave me alone")).toEqual({
      matched: true,
      quote: "Leave me alone"
    });
  });

  it("flags already sold plus cancel in one turn, and quotes that turn", () => {
    expect(matchSpokenOptOut("I didn't already sold it. Cancel, please.")).toEqual({
      matched: true,
      quote: "I didn't already sold it. Cancel, please."
    });
    expect(matchSpokenOptOut("we already sold, cancel this")).toEqual({
      matched: true,
      quote: "we already sold, cancel this"
    });
  });

  it("quotes the joined span when the match spans a turn boundary", () => {
    expect(matchSpokenOptOut("stop\ncalling me")).toEqual({
      matched: true,
      quote: "stop\ncalling me"
    });
    // The span that matches is not always the first one tried: the
    // unrelated opening turn is skipped and the two matching turns join.
    expect(matchSpokenOptOut("hello there\nstop\ncalling me")).toEqual({
      matched: true,
      quote: "stop\ncalling me"
    });
  });

  it("flags a caller who says they cancelled, and leaves a reschedule alone", () => {
    expect(matchSpokenOptOut("I cancelled it")).toEqual({
      matched: true, // pragma: allowlist secret
      quote: "I cancelled it"
    });
    expect(matchSpokenOptOut("I canceled it")).toEqual({
      matched: true, // pragma: allowlist secret
      quote: "I canceled it"
    });
    expect(matchSpokenOptOut("I've already cancelled everything")).toEqual({
      matched: true, // pragma: allowlist secret
      quote: "I've already cancelled everything"
    });
    expect(matchSpokenOptOut("I cancelled it, don't cancel the other one")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I cancelled it, can we reschedule")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I cancelled the photos")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I cancelled that appointment")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I cancelled the appointment")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I cancelled it for 3")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I didn't cancel it")).toEqual({
      matched: false,
      quote: ""
    });
  });

  it("does not flag benign uses or half of the already sold combination", () => {
    expect(matchSpokenOptOut("Stop by the office tomorrow")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("call me back")).toEqual({ matched: false, quote: "" });
    expect(matchSpokenOptOut("Don't stop calling, I need the update")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("cancel the appointment")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I already sold it")).toEqual({ matched: false, quote: "" });
    // Both halves in different turns: a status update plus a reschedule,
    // not an opt-out.
    expect(matchSpokenOptOut("Yeah, we already sold the house.\nOkay, cancel then.")).toEqual({
      matched: false,
      quote: ""
    });
    expect(
      matchSpokenOptOut("We already sold the house.\nCancel my appointment next Tuesday.")
    ).toEqual({ matched: false, quote: "" });
    // The cancel is negated in the same turn.
    expect(
      matchSpokenOptOut("We already sold the house, please don't cancel the showing")
    ).toEqual({ matched: false, quote: "" });
    expect(matchSpokenOptOut("We already sold it, do not cancel anything")).toEqual({
      matched: false,
      quote: ""
    });
    // The sale is negated in the same turn.
    expect(matchSpokenOptOut("The house hasn't already sold, cancel the showing")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("It's not already sold, cancel the appointment")).toEqual({
      matched: false,
      quote: ""
    });
    // A deny phrase in the same turn as the combination.
    expect(
      matchSpokenOptOut("Don't stop calling, we already sold, cancel this")
    ).toEqual({ matched: false, quote: "" });
    expect(matchSpokenOptOut("")).toEqual({ matched: false, quote: "" });
  });

  it("does not flag negated stop phrases on a call", () => {
    // Bugbot (PR #2436, "Negated stop phrases flag as opt-out"): the
    // deny list only covered "don't stop" and "do not stop" immediately
    // before "stop", so "never stop calling", "won't stop calling", and
    // "don't ever stop calling" flagged as opt-outs.
    expect(matchSpokenOptOut("Never stop calling, I love these updates")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("I won't stop calling, keep me posted")).toEqual({
      matched: false,
      quote: ""
    });
    expect(matchSpokenOptOut("Don't ever stop calling me")).toEqual({
      matched: false,
      quote: ""
    });
  });

  it("flags a real stop later in a mixed message on a call", () => {
    // Bugbot follow-up (PR #2436, thread c7A-Eg6): same scoping as the
    // SMS detector; the deny only covers the stop phrase that is itself
    // negated, so a separate real stop later in the same call still flags.
    expect(
      matchSpokenOptOut("I never stop getting these calls. Please stop calling me.")
    ).toEqual({
      matched: true,
      quote: "I never stop getting these calls. Please stop calling me."
    });
    expect(
      matchSpokenOptOut("I cannot stop thinking about it, but please stop texting me.")
    ).toEqual({
      matched: true,
      quote: "I cannot stop thinking about it, but please stop texting me."
    });
    expect(matchSpokenOptOut("Don't stop. Please stop calling me.")).toEqual({
      matched: true,
      quote: "Don't stop. Please stop calling me."
    });
  });
});

describe("applyDoNotContact tag cleanup", () => {
  const tagged = {
    id: "c1",
    customer_e164: PHONE,
    alias_e164s: [],
    display_name: "Susan Nelson",
    do_not_contact: false,
    tags: ["Needs Follow Up", "Engaged", "Hot Lead", "needs follow up", "Engaged"]
  };

  it("strips follow-up tags case-insensitively and keeps the rest", async () => {
    const db = client([
      ok([{ ...tagged }]),
      ok([{ id: "c1" }]),
      ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "job-8bb51e8c",
      quote: "I don't need a realtor. Please stop now.",
      reason: "asked not to be contacted",
      nowIso: "2026-11-04T18:00:00.000Z"
    });
    expect(result).toMatchObject({
      ok: true,
      strippedTags: ["Needs Follow Up", "Engaged", "needs follow up"],
      tagsSweepComplete: true
    });
    const strip = db.calls.find(
      (c) =>
        c.table === "contacts" &&
        c.op === "update" &&
        Array.isArray((c.payload as { tags?: unknown }).tags)
    );
    expect(strip?.payload).toMatchObject({ tags: ["Hot Lead"] });
  });

  it("skips the write when there is nothing to strip", async () => {
    const db = client([
      ok([{ ...tagged, tags: ["Hot Lead"] }]),
      ok([{ id: "c1" }]),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "j1",
      quote: "stop",
      reason: "asked not to be contacted"
    });
    expect(result).toMatchObject({ ok: true, strippedTags: [], tagsSweepComplete: true });
    expect(db.calls.filter((c) => c.table === "contacts")).toHaveLength(2);
  });

  it("keeps the flag when the tag write fails and reports it", async () => {
    const db = client([
      ok([{ ...tagged }]),
      ok([{ id: "c1" }]),
      bad("tag write boom"),
      ok([]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: PHONE,
      source: "sms",
      sourceId: "j1",
      quote: "stop",
      reason: "asked not to be contacted"
    });
    expect(result).toMatchObject({
      ok: true,
      strippedTags: [],
      tagsSweepComplete: false
    });
  });
});

describe("Gina Consul alias contact", () => {
  const GINA_PHONE = "+17195550128";
  const GINA_STOP = "Stop texting me.";

  it("flags the email-keyed contact, cancels the cadence, then the only reply is the plain confirmation", async () => {
    const gina = {
      id: "c-gina",
      customer_e164: "email:redacted09@example.com",
      alias_e164s: [GINA_PHONE],
      display_name: "Gina Consul",
      do_not_contact: false,
      tags: ["WeightlossChampion", "weightloss champion", "WLC text"]
    };
    const run = {
      id: "run-gina",
      status: "awaiting_reply",
      context: { trigger: { from: GINA_PHONE }, vars: { lead_phone: GINA_PHONE } },
      revision: 2,
      flow_id: "flow-wlc"
    };
    const db = client([
      ok([gina]),
      ok([{ id: "c-gina" }]),
      ok([run]),
      ok([{ id: "flow-wlc", name: "WLC text" }]),
      ok([{ id: "run-gina" }]),
      ok([]),
      ok([]),
      ok([])
    ]);
    const result = await applyDoNotContact(db, {
      businessId: BIZ,
      phoneE164: GINA_PHONE,
      source: "sms",
      sourceId: "job-0afd4fc3",
      quote: GINA_STOP,
      reason: "asked not to be contacted",
      nowIso: "2026-11-12T16:58:11.955Z"
    });
    expect(result).toMatchObject({
      ok: true,
      contactId: "c-gina",
      phoneE164: GINA_PHONE,
      canceledRuns: 1,
      stoppedFlowNames: ["WLC text"],
      strippedTags: [],
      tagsSweepComplete: true
    });
    const lookup = db.calls.find((c) => c.table === "contacts" && c.op === "select");
    expect(lookup?.or).toContain(GINA_PHONE);
    expect(lookup?.or).toContain("alias_e164s");
    const flag = db.calls.find((c) => c.table === "contacts" && c.op === "update");
    expect(flag?.payload).toMatchObject({
      do_not_contact: true,
      do_not_contact_quote: GINA_STOP
    });
    const cancel = db.calls.find((c) => c.table === "ai_flow_runs" && c.op === "update");
    expect(cancel?.payload).toMatchObject({ status: "canceled" });
    // The confirmation is composed only after that write, and it is not
    // the carrier boilerplate or the role-flipped model sentence.
    expect(stopReplyText(true)).toBe("Understood, you won't hear from us again.");
    expect(stopReplyText(true)).not.toMatch(/please stop messaging me/i);
    expect(stopReplyText(true)).not.toMatch(/removed you/i);
    expect(stopReplyText(true)).not.toMatch(/transactional/i);
    expect(stopReplyText(true, "es")).toBe("Entendido, no volverá a saber de nosotros.");
  });
});

describe("stopReplyText", () => {
  it("confirms only after persistence, in the plain sentence", () => {
    expect(stopReplyText(true)).toBe("Understood, you won't hear from us again.");
    expect(stopReplyText(true)).not.toBe(DO_NOT_CONTACT_NEUTRAL_ACK);
    expect(stopReplyText(true)).not.toMatch(/opted out/i);
  });

  it("names no removal when persistence failed", () => {
    expect(stopReplyText(false)).toBe(DO_NOT_CONTACT_NEUTRAL_ACK);
    expect(stopReplyText(false)).not.toMatch(/remov|unsubscrib|opted out|opt-out/i);
    expect(stopReplyText(false, "es")).toBe(
      "Gracias por avisarnos. He pasado su solicitud al equipo."
    );
    expect(stopReplyText(false, "es")).not.toMatch(/remov|unsubscrib|opted out|opt-out/i);
  });
});

describe("postDoNotContactReviewWithRetry", () => {
  const body = { source: "sms", businessId: BIZ, phoneE164: PHONE, message: "stop", sourceId: "j" };

  it("retries a failed post and returns the eventual decision", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(Response.json({ ok: true, data: { flagged: true } }));
    await expect(
      postDoNotContactReviewWithRetry({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: fetchFn as unknown as typeof fetch,
        delayMs: 0
      })
    ).resolves.toBe("flagged");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("does not retry a decision or a skipped post", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, data: { flagged: false } })
    );
    await expect(
      postDoNotContactReviewWithRetry({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: fetchFn as unknown as typeof fetch,
        delayMs: 0
      })
    ).resolves.toBe("clear");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await expect(
      postDoNotContactReviewWithRetry({
        platformBaseUrl: "",
        bearer: "s",
        body,
        fetchFn: fetchFn as unknown as typeof fetch
      })
    ).resolves.toBe("skipped");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("gives up after the configured attempts", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new Error("network");
    });
    await expect(
      postDoNotContactReviewWithRetry({
        platformBaseUrl: "https://app.example",
        bearer: "s",
        body,
        fetchFn: fetchFn as unknown as typeof fetch,
        attempts: 2,
        delayMs: 0
      })
    ).resolves.toBe("failed");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("lockstep and wiring", () => {
  it("cancels the same run states as the owner stop tool", () => {
    expect([...DO_NOT_CONTACT_STOPPABLE_STATUSES]).toEqual([...LEAD_STOPPABLE_STATUSES]);
  });

  it("the flow engine, the sweep, STOP, and inbound SMS all call the shared gate", () => {
    const worker = readFileSync(join(ROOT, "supabase/functions/ai-flow-worker/index.ts"), "utf8");
    expect(worker).toContain(
      "!internalAgentSend && (await isContactDoNotContact(supabase, run.business_id, toE164))"
    );
    expect(worker).toContain("DO_NOT_CONTACT_SKIP_REASON");
    expect(worker).toContain("droppedDoNotContact");
    const sweep = readFileSync(join(ROOT, "supabase/functions/call-summary-sweep/index.ts"), "utf8");
    expect(sweep).toContain('job === "do_not_contact"');
    expect(sweep).toContain("processDoNotContactSweep");
    const inbound = readFileSync(
      join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    expect(inbound).toContain("ensureStopIsDoNotContact");
    const sms = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
    const at = sms.indexOf("await postDoNotContactReviewWithRetry");
    expect(at).toBeGreaterThan(-1);
    const hook = sms.slice(at, at + 700);
    expect(hook).toContain("postDoNotContactReview");
    expect(hook).toContain('source: "sms"');
    expect(hook).toContain("phoneE164: fromE164");
    expect(hook).not.toContain("suppress_reply");
  });

  it("stores the opt-out before the classifier and before any coworker reply", () => {
    const sms = readFileSync(join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"), "utf8");
    const stopAt = sms.indexOf("const explicitStop =");
    const reviewAt = sms.indexOf("await postDoNotContactReviewWithRetry");
    const rowboatAt = sms.indexOf('from("sms_rowboat_threads")');
    expect(stopAt).toBeGreaterThan(-1);
    expect(reviewAt).toBeGreaterThan(stopAt);
    expect(rowboatAt).toBeGreaterThan(reviewAt);
    expect(sms.slice(stopAt, reviewAt)).toContain("!explicitStop");
    const sendAt = sms.indexOf("stopReplyText(persisted,", stopAt);
    expect(sendAt).toBeGreaterThan(sms.indexOf("sms_set_opt_out", stopAt));
    expect(sendAt).toBeLessThan(rowboatAt);

    const inbound = readFileSync(
      join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const start = inbound.indexOf("Deterministic explicit-stop precedence");
    const resume = inbound.indexOf("wait_for_reply resume", start);
    const block = inbound.slice(start, resume);
    const persistAt = block.indexOf("persistExplicitStop");
    const replyAt = block.indexOf("SMS_NATURAL_STOP_REPLY");
    const confirmingAt = block.indexOf('settleStopClaim("confirming", "claimed")');
    expect(persistAt).toBeGreaterThan(-1);
    expect(confirmingAt).toBeGreaterThan(-1);
    // The confirming row exists before the slow opt-out write, so a second
    // copy of the same text can see it in the duplicate window.
    expect(confirmingAt).toBeLessThan(persistAt);
    expect(replyAt).toBeGreaterThan(persistAt);
    expect(block).toContain("safeModeForwardDeferred");
    // The claimable pending row is inserted only after the stop has returned.
    // (The claim-to-pending convert update sits before the reply and is
    // not an insert, so the search starts after the reply.)
    const pendingAt = block.indexOf('status: "pending"', replyAt);
    expect(pendingAt).toBeGreaterThan(replyAt);
    expect(block).not.toContain("SMS_STOP_REPLY");
    expect(block).not.toContain("rowboat");
    const helper = inbound.slice(
      inbound.indexOf("async function persistExplicitStop"),
      inbound.indexOf("Deterministic explicit-stop precedence")
    );
    const optAt = helper.indexOf("sms_set_opt_out");
    const decideAt = helper.indexOf("decideExplicitStopDnc");
    expect(optAt).toBeGreaterThan(-1);
    // The DNC decision (which can return not_a_stop) is made before the
    // carrier opt-out is written, so a text that is not a stop writes nothing.
    expect(decideAt).toBeGreaterThan(-1);
    expect(decideAt).toBeLessThan(optAt);
    const safeAt = inbound.indexOf('gate.kind === "safe_mode_forward"');
    const safeStop = inbound.indexOf("matchesExplicitStopRequest", safeAt);
    const safeEnqueue = inbound.indexOf("evaluateAndEnqueueAiFlows", safeAt);
    expect(safeStop).toBeGreaterThan(safeAt);
    expect(safeEnqueue).toBeGreaterThan(safeStop);
    // Bare STOP keeps the carrier confirmation. Natural-language stops do not.
    expect(inbound).toContain('edgeMessage("SMS_STOP_REPLY"');
  });

  it("decides not_a_stop before writing the carrier opt-out, and every caller falls through", () => {
    const inbound = readFileSync(
      join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    // The DNC decision (which can return not_a_stop) is made before the
    // carrier opt-out is written, so a text that is not a stop writes nothing.
    const helper = inbound.slice(
      inbound.indexOf("async function persistExplicitStop"),
      inbound.indexOf("Deterministic explicit-stop precedence")
    );
    const decideAt = helper.indexOf("decideExplicitStopDnc");
    const optAt = helper.indexOf("sms_set_opt_out");
    expect(decideAt).toBeGreaterThan(-1);
    expect(optAt).toBeGreaterThan(-1);
    expect(decideAt).toBeLessThan(optAt);
    // The decide helper settles the review route before anything is written.
    const decideHelper = inbound.slice(
      inbound.indexOf("async function decideExplicitStopDnc"),
      inbound.indexOf("async function persistExplicitStop")
    );
    expect(decideHelper).toContain("ensureStopIsDoNotContact");

    // Safe Mode: a not_a_stop verdict after persist falls through to the
    // flow enqueue instead of sending the stop confirmation.
    const safe = inbound.slice(
      inbound.indexOf("A natural-language stop still has to be stored"),
      inbound.indexOf("Deterministic explicit-stop precedence")
    );
    const safeCheck = safe.indexOf('persisted.dnc === "not_a_stop"');
    const safeReply = safe.indexOf("SMS_NATURAL_STOP_REPLY");
    expect(safeCheck).toBeGreaterThan(-1);
    expect(safeReply).toBeGreaterThan(safeCheck);

    // Normal path: the decision is made before the done row exists, and a
    // not_a_stop verdict falls through to the normal pending insert. The
    // done row is the claim, placed before the decide by the AARJK fix,
    // so the pin here is that the not_a_stop branch comes before the
    // persist call (the opt-out write), not before the claim.
    const normal = inbound.slice(
      inbound.indexOf("Deterministic explicit-stop precedence"),
      inbound.indexOf("Safe Mode could not forward. Store the stop")
    );
    const normalDecide = normal.indexOf("decideExplicitStopDnc");
    const normalNotAStop = normal.indexOf('=== "not_a_stop"');
    const normalPersist = normal.indexOf("persistExplicitStop(stopText");
    expect(normalDecide).toBeGreaterThan(-1);
    expect(normalNotAStop).toBeGreaterThan(-1);
    expect(normalPersist).toBeGreaterThan(-1);
    expect(normalNotAStop).toBeLessThan(normalPersist);

    // Safe Mode deferred: a not_a_stop verdict after persist falls through
    // to the normal pending insert instead of storing the stop.
    const deferred = inbound.slice(
      inbound.indexOf("Safe Mode could not forward. Store the stop"),
      inbound.indexOf("Persist the inbound job BEFORE")
    );
    const deferredCheck = deferred.indexOf('persisted.dnc === "not_a_stop"');
    const deferredReply = deferred.indexOf("SMS_NATURAL_STOP_REPLY");
    expect(deferredCheck).toBeGreaterThan(-1);
    expect(deferredReply).toBeGreaterThan(deferredCheck);
  });

    describe("explicit-stop claim state machine (round 5 structural fix)", () => {
    // The claim is a row with status "claimed", a marker only the claim
    // has, never plain done. Every later transition is a conditional
    // update by id AND status "claimed" (claimed -> confirming on a
    // real stop, confirming -> done once the opt-out, the DNC flag and
    // the confirmation have all succeeded, claimed -> pending on
    // not_a_stop), and a zero-row result means another attempt already
    // owns the settlement: return 200 without enqueueing or sending
    // anything. (Round 6 refined the zero-row stop branch: it returns
    // 200 without resending only when the row is done or pending; a
    // confirming row resumes the unfinished steps. See the round-6
    // block below.) Every not_a_stop path either hands the text to the worker through that one transition or
    // returns; no path falls through to resume waits / enqueue flows /
    // 200 enqueued:true while the row stays done+suppress_reply.
    function claimBlocks() {
      const inbound = readFileSync(
        join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
        "utf8"
      );
      const normal = inbound.slice(
        inbound.indexOf("Deterministic explicit-stop precedence"),
        inbound.indexOf("Safe Mode could not forward. Store the stop")
      );
      const guard = inbound.slice(
        inbound.indexOf("Duplicate-delivery guard:"),
        inbound.indexOf("Deterministic explicit-stop precedence")
      );
      return { inbound, normal, guard };
    }

    const cases: Array<{ name: string; assert: (b: ReturnType<typeof claimBlocks>) => void }> = [
      {
        name: "first delivery stop: claim inserted before the pre-check and the decide with status claimed",
        assert: ({ normal }) => {
          const claimAt = normal.indexOf('status: "claimed"');
          expect(claimAt).toBeGreaterThan(-1);
          const precheckAt = normal.indexOf("explicitStopIsNotAStop(stopText)");
          const decideAt = normal.indexOf("decideExplicitStopDnc(stopText)");
          expect(precheckAt).toBeGreaterThan(-1);
          expect(decideAt).toBeGreaterThan(-1);
          expect(claimAt).toBeLessThan(precheckAt);
          expect(claimAt).toBeLessThan(decideAt);
          // The claim is the only job insert that creates a claimed row
          // on this path: on a stop verdict it already is the settled
          // row, so no second insert follows the decide. (Round 8
          // added a second insert in this block: the takeover
          // fallback's duplicate-suppressed audit row, a done row with
          // suppress_reply for a suppressed duplicate delivery, not a
          // claim row.)
          expect(normal.match(/status: "claimed"/g)?.length ?? 0).toBe(1);
          // The claimed status needs a migration that adds it to the
          // sms_inbound_jobs status check.
          const migrations = readdirSync(join(ROOT, "supabase/migrations")).filter((f) =>
            f.endsWith(".sql")
          );
          const claimed = migrations.some((f) => {
            const sql = readFileSync(join(ROOT, "supabase/migrations", f), "utf8");
            return sql.includes("'claimed'") && sql.includes("sms_inbound_jobs_status_check");
          });
          expect(claimed).toBe(true);
        }
      },
      {
        name: "first delivery not_a_stop: the claim becomes the pending job through the one transition",
        assert: ({ normal }) => {
          const notAStopAt = normal.indexOf('=== "not_a_stop"');
          expect(notAStopAt).toBeGreaterThan(-1);
          const branch = normal.slice(notAStopAt, normal.indexOf("} else {", notAStopAt));
          expect(branch).toContain('settleStopClaim("pending", "claimed")');
          // A zero-row settle means another attempt owns it: return
          // 200 without enqueueing or sending anything.
          expect(branch).toContain("alreadySettled()");
          // No 200 enqueued in this block: the text reaches the worker
          // through the pending claim row, not a fresh enqueue here.
          expect(branch).not.toContain("enqueued: true");
        }
      },
      {
        name: "same-event redelivery: the settle matches by event id AND the claimed marker, zero rows returns 200",
        assert: ({ normal }) => {
          // The 23505 case records that a row for this event exists.
          expect(normal).toContain("stopClaimExists = true");
          const settleAt = normal.indexOf("settleStopClaim");
          expect(settleAt).toBeGreaterThan(-1);
          const settle = normal.slice(settleAt);
          expect(settle).toContain('.eq("telnyx_event_id", eventId)');
          // The settle is conditional on the from-state (claimed for
          // the first transition, confirming for the final one).
          expect(settle).toContain('.eq("status", from)');
          expect(settle).toContain('.select("id")');
          // Two-phase (round 6): claimed -> confirming before the side
          // effects, confirming -> done only after they all succeed.
          expect(normal).toContain('settleStopClaim("confirming", "claimed")');
          expect(normal).toContain('settleStopClaim("done", "confirming")');
          expect(normal).toContain('skipped: "explicit_stop_already_settled"');
        }
      },
      {
        name: "different-event redelivery during the pre-check: the claim exists before the pre-check and the guard sees it",
        assert: ({ normal, guard }) => {
          const claimAt = normal.indexOf('status: "claimed"');
          const precheckAt = normal.indexOf("explicitStopIsNotAStop(stopText)");
          expect(claimAt).toBeGreaterThan(-1);
          expect(precheckAt).toBeGreaterThan(-1);
          expect(claimAt).toBeLessThan(precheckAt);
          // The duplicate guard has no status filter, so a claimed row
          // counts as a duplicate prior while it is young (round 6
          // skips a claimed prior older than the takeover threshold).
          expect(guard).toContain('.from("sms_inbound_jobs")');
          expect(guard).not.toContain('.eq("status"');
        }
      },
      {
        name: "different-event redelivery during the decide call: the claim is in place and the settle is a compare-and-set",
        assert: ({ normal }) => {
          const claimAt = normal.indexOf('status: "claimed"');
          const decideAt = normal.indexOf("decideExplicitStopDnc(stopText)");
          expect(claimAt).toBeGreaterThan(-1);
          expect(decideAt).toBeGreaterThan(-1);
          expect(claimAt).toBeLessThan(decideAt);
          // The settle after the decide is conditional on the marker.
          const settleAt = normal.indexOf("settleStopClaim");
          expect(settleAt).toBeGreaterThan(-1);
          const settle = normal.slice(settleAt);
          expect(settle).toContain('.eq("id", stopClaimJobId)');
          expect(settle).toContain('.eq("status", from)');
        }
      },
      {
        name: "update failure: a failed settle returns 500 so Telnyx redelivers",
        assert: ({ normal }) => {
          const settleAt = normal.indexOf("settleStopClaim");
          expect(settleAt).toBeGreaterThan(-1);
          const settle = normal.slice(settleAt);
          expect(settle).toContain('error: "explicit_stop_claim_settle_failed"');
          expect(settle).toContain("status: 500");
        }
      }
    ];

    it.each(cases)("$name", ({ assert }) => assert(claimBlocks()));
  });

  describe("explicit-stop claim recovery (round 6)", () => {
    // Round 6 fixes the three gaps round 5 left open. Item 1 follows
    // NCPO's deeper direction: the claim stays non-terminal
    // (claimed -> confirming) until the opt-out, the DNC flag and the
    // confirmation have all succeeded, and only then moves to done. A
    // redelivery resumes an unfinished confirming claim
    // idempotently; a zero-row settle against a pending (not_a_stop)
    // claim never writes an opt-out. The sms_opt_outs-row-as-settled
    // shortcut is removed. Item 2 recovers orphaned claimed and
    // confirming rows (redelivery takeover + the inbound sweep).
    // Item 3 widens the duplicate guard window to 30s.
    function round6Blocks() {
      const inbound = readFileSync(
        join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
        "utf8"
      );
      const normal = inbound.slice(
        inbound.indexOf("Deterministic explicit-stop precedence"),
        inbound.indexOf("Safe Mode could not forward. Store the stop")
      );
      const guard = inbound.slice(
        inbound.indexOf("Duplicate-delivery guard:"),
        inbound.indexOf("Deterministic explicit-stop precedence")
      );
      const shared = readFileSync(
        join(ROOT, "supabase/functions/_shared/sms_auto_responder.ts"),
        "utf8"
      );
      const replyWindow = readFileSync(
        join(ROOT, "supabase/functions/_shared/sms_reply_window.ts"),
        "utf8"
      );
      const migrations = readdirSync(join(ROOT, "supabase/migrations")).filter((f) =>
        f.endsWith(".sql")
      );
      const migrationSql = migrations.map((f) =>
        readFileSync(join(ROOT, "supabase/migrations", f), "utf8")
      );
      // Scope to the reclaim function itself: a migration may redefine it
      // alongside unrelated functions that legitimately mention done rows.
      const reclaimSql = migrationSql
        .filter(
          (sql) =>
            sql.includes("sms_reclaim_stale_processing_jobs") &&
            (sql.includes("status = 'claimed'") || sql.includes("status = 'confirming'"))
        )
        .map((sql) =>
          sql.slice(sql.indexOf("create or replace function sms_reclaim_stale_processing_jobs"))
        )
        .join("\n");
      const confirmingMigration = migrationSql.filter(
        (sql) =>
          sql.includes("'confirming'") && sql.includes("sms_inbound_jobs_status_check")
      );
      return { inbound, normal, guard, shared, replyWindow, reclaimSql, confirmingMigration };
    }

    const cases: Array<{ name: string; assert: (b: ReturnType<typeof round6Blocks>) => void }> = [
      {
        name: "item 1: a stop verdict moves the claim to confirming before any side effect, and to done only after all three succeed",
        assert: ({ normal, confirmingMigration }) => {
          // The claim stays non-terminal until the opt-out, the DNC
          // flag and the confirmation have all succeeded. The first
          // transition (claimed -> confirming) serializes the verdict
          // before any side effect; the final transition
          // (confirming -> done) happens only after the send.
          const confirmingAt = normal.indexOf('settleStopClaim("confirming", "claimed")');
          expect(confirmingAt).toBeGreaterThan(-1);
          const persistAt = normal.indexOf("persistExplicitStop(stopText, decidedDnc");
          expect(persistAt).toBeGreaterThan(-1);
          expect(confirmingAt).toBeLessThan(persistAt);
          const sendAt = normal.indexOf("idempotencyKey: stopReplyIdem");
          expect(sendAt).toBeGreaterThan(-1);
          const doneAt = normal.indexOf('settleStopClaim("done", "confirming")');
          expect(doneAt).toBeGreaterThan(-1);
          expect(sendAt).toBeLessThan(doneAt);
          // The confirming status needs a migration that adds it to
          // the sms_inbound_jobs status check.
          expect(confirmingMigration.length).toBeGreaterThanOrEqual(1);
          expect(confirmingMigration.join("\n")).toContain("'confirming'");
        }
      },
      {
        name: "item 1: a zero-row settle against a pending (not_a_stop) claim returns 200 and never writes an opt-out",
        assert: ({ normal }) => {
          // Bugbot (ACrSF): a winning not_a_stop attempt settles the
          // claim to pending and writes no opt-out on purpose. A losing
          // stop attempt whose settle returns zero rows must not opt
          // the sender out. The zero-row branch reads the settled row's
          // status and returns already-settled for a pending row,
          // without touching the opt-out.
          const stopAt = normal.indexOf('settleStopClaim("confirming", "claimed")');
          expect(stopAt).toBeGreaterThan(-1);
          const stopBranch = normal.slice(stopAt);
          expect(stopBranch).toContain('.from("sms_inbound_jobs")');
          expect(stopBranch).toContain("alreadySettled()");
          // The opt-out shortcut is gone: the branch never reads
          // sms_opt_outs to decide it is settled.
          expect(stopBranch).not.toContain('.from("sms_opt_outs")');
          // The already-settled return for a non-confirming row
          // precedes the persist, so a pending row never reaches the
          // opt-out write.
          const settledAt = stopBranch.indexOf("alreadySettled()");
          const persistAt = stopBranch.indexOf("persistExplicitStop(stopText, decidedDnc");
          expect(settledAt).toBeGreaterThan(-1);
          expect(persistAt).toBeGreaterThan(-1);
          expect(settledAt).toBeLessThan(persistAt);
        }
      },
      {
        name: "item 1: a confirming claim resumes on redelivery, so a 503 on the confirmation send is retried exactly once",
        assert: ({ normal }) => {
          // lupe (ACpyo): after a 503 on the confirmation send, the
          // redelivery must resend, not return already-settled. The
          // claim is still confirming (it only moves to done after the
          // send), so the redelivery's zero-row branch falls through
          // to the persist and the send. The send uses the same
          // per-event stopReplyIdem key, so Telnyx dedupes if the
          // first send actually delivered, and the final settle to done
          // means the next redelivery returns already-settled instead
          // of resending again. A failed resend returns 503 so Telnyx
          // redelivers.
          const stopAt = normal.indexOf('settleStopClaim("confirming", "claimed")');
          expect(stopAt).toBeGreaterThan(-1);
          const stopBranch = normal.slice(stopAt);
          // The zero-row branch checks the row status and only resumes
          // when it is confirming.
          expect(stopBranch).toContain('.select("status")');
          expect(stopBranch).toContain('!== "confirming"');
          // One send call site on the stop path, with the per-event key.
          expect(normal.match(/sendOperationalSms/g)?.length ?? 0).toBe(1);
          expect(stopBranch).toContain("idempotencyKey: stopReplyIdem");
          // The final settle to done follows the send.
          const sendAt = stopBranch.indexOf("idempotencyKey: stopReplyIdem");
          const doneAt = stopBranch.indexOf('settleStopClaim("done", "confirming")');
          expect(sendAt).toBeGreaterThan(-1);
          expect(doneAt).toBeGreaterThan(-1);
          expect(sendAt).toBeLessThan(doneAt);
          // A failed resend returns 503 so Telnyx redelivers again.
          expect(stopBranch).toContain('error: "compliance_reply_failed"');
          expect(stopBranch).toContain("status: 503");
        }
      },
      {
        name: "item 2a: a claimed or confirming row older than the takeover threshold is taken over by the next redelivery",
        assert: ({ inbound, guard }) => {
          // A crash between the claim insert and the settle orphans
          // the claimed row, and a crash while confirming orphans the
          // confirming row. The threshold is well above the classifier
          // timeout (8s) and the worst-case decide (pre-check plus
          // review retries), so a live attempt is never taken over.
          expect(inbound).toContain("STALE_CLAIMED_TAKEOVER_MS = 120_000");
          // The guard fetches the row status and skips a claimed or
          // confirming prior past the threshold, matching the text by
          // fingerprint.
          expect(guard).toContain('.select("id, created_at, telnyx_event_id, payload, status")');
          expect(guard).toContain('status === "claimed"');
          expect(guard).toContain('status === "confirming"');
          expect(guard).toContain("STALE_CLAIMED_TAKEOVER_MS");
          expect(guard).toContain("normalizeSmsFingerprint");
          // The guard lookback covers the threshold, or a stale row
          // would never be fetched.
          expect(guard).toContain(
            "Math.max(DUPLICATE_DELIVERY_WINDOW_MS, STALE_CLAIMED_TAKEOVER_MS)"
          );
        }
      },
      {
        name: "item 2a: a claimed or confirming row younger than the takeover threshold still suppresses the redelivery",
        assert: ({ guard }) => {
          // Only a prior older than the threshold is skipped; a young
          // one (the first attempt may still be live) still suppresses,
          // and it must match the text.
          expect(guard).toContain("incoming.atMs - r.atMs > STALE_CLAIMED_TAKEOVER_MS");
          expect(guard).toContain("normalizeSmsFingerprint");
        }
      },
      {
        name: "item 2b: the inbound sweep moves stale claimed and confirming rows back to pending",
        assert: ({ reclaimSql }) => {
          // A migration redefines sms_reclaim_stale_processing_jobs to
          // reclaim stale claimed and confirming rows older than the
          // sweep interval. Round 7: a stale claimed row ALWAYS goes
          // back to pending with the reply unsuppressed so the worker
          // still processes the text; the sweep never settles on a
          // per-sender opt-out row. A stale confirming row always goes
          // back to pending: its opt-out may be written but its
          // confirmation may not have gone out, so the worker finishes
          // it under this event's idempotency key.
          expect(reclaimSql).toContain("status = 'claimed'");
          expect(reclaimSql).toContain("status = 'confirming'");
          expect(reclaimSql).not.toContain("sms_opt_outs");
          expect(reclaimSql).toContain("status = 'pending'");
          expect(reclaimSql).not.toContain("status = 'done'");
          expect(reclaimSql).toContain("created_at < now() - p_stale");
          expect(reclaimSql).toContain(
            "grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role"
          );
        }
      },
      {
        name: "item 3: the duplicate guard window covers the full pre-check plus settle time (at least 30s)",
        assert: ({ shared, replyWindow }) => {
          const match = shared.match(/DUPLICATE_DELIVERY_WINDOW_MS = ([\d_]+)/);
          expect(match).not.toBeNull();
          const windowMs = Number((match as RegExpMatchArray)[1].replace(/_/g, ""));
          expect(windowMs).toBeGreaterThanOrEqual(30_000);
          expect(replyWindow).toContain("30s");
          expect(replyWindow).not.toContain("10s");
        }
      }
    ];

    it.each(cases)("$name", ({ assert }) => assert(round6Blocks()));
  });

  describe("explicit-stop claim recovery (round 7)", () => {
    // Round 7 fixes the three gaps round 6 left open, plus the
    // stop-confirmation 503 redelivery (ACpyo). One table-driven test
    // covers all four. Item 1 (ADvqS): a redelivery of a confirming
    // claim resumes the unfinished stop steps on EITHER not_a_stop path,
    // not only on the stop branch, and alreadySettled is only returned
    // for done or pending rows. The resume forces the opt-out write for
    // a committed stop even when the re-decide returns not_a_stop.
    // Item 2 (ADvqV): a stale claimed or confirming row is taken over
    // atomically (conditional update on id plus old status and claim
    // time) and adopted as this delivery's claim row, so there is
    // exactly one row per event and the sweep never replays it.
    // Item 3 (ADvqX): the sweep ALWAYS moves stale claimed rows to
    // pending so the worker classifies them, and never closes them
    // based on a per-sender opt-out row. Item 4 (ACpyo): after a 503 on
    // the confirmation send, the redelivery resends under the same
    // per-event idempotency key instead of returning already-settled.
    function round7Blocks() {
      const inbound = readFileSync(
        join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
        "utf8"
      );
      const normal = inbound.slice(
        inbound.indexOf("Deterministic explicit-stop precedence"),
        inbound.indexOf("Safe Mode could not forward. Store the stop")
      );
      const guard = inbound.slice(
        inbound.indexOf("Duplicate-delivery guard:"),
        inbound.indexOf("Deterministic explicit-stop precedence")
      );
      const migrations = readdirSync(join(ROOT, "supabase/migrations")).filter((f) =>
        f.endsWith(".sql")
      );
      // The latest migration redefining the sweep is the live one; the
      // older definition is superseded, so assert on it alone.
      const reclaimFiles = migrations.filter((f) => {
        const sql = readFileSync(join(ROOT, "supabase/migrations", f), "utf8");
        return sql.includes("create or replace function sms_reclaim_stale_processing_jobs");
      });
      const latestReclaim = reclaimFiles.sort().at(-1) as string;
      const latestReclaimSql = readFileSync(
        join(ROOT, "supabase/migrations", latestReclaim),
        "utf8"
      );
      // Scope to the reclaim function itself, as in round 6 above.
      const reclaimSql = latestReclaimSql.slice(
        latestReclaimSql.indexOf("create or replace function sms_reclaim_stale_processing_jobs")
      );
      const persistFn = inbound.slice(
        inbound.indexOf("async function persistExplicitStop"),
        inbound.indexOf("if (isStopKeyword(bodyNorm))")
      );
      return { inbound, normal, guard, reclaimSql, persistFn };
    }

    const cases: Array<{ name: string; assert: (b: ReturnType<typeof round7Blocks>) => void }> = [
      {
        name: "ADvqS: a confirming claim resumes on a not_a_stop redelivery",
        assert: ({ normal, persistFn }) => {
          // Bugbot (ADvqS): both not_a_stop paths settled to pending
          // and returned alreadySettled on zero rows, so a confirming
          // row never resumed and the compliance reply never went out.
          // A zero-row settle on a not_a_stop path now looks up the
          // row and resumes the unfinished stop steps when it is
          // confirming, returning already-settled only for a done or
          // pending row.
          const precheckAt = normal.indexOf("explicitStopIsNotAStop(stopText)");
          expect(precheckAt).toBeGreaterThan(-1);
          const precheckBranch = normal.slice(
            precheckAt,
            normal.indexOf("decideExplicitStopDnc(stopText)", precheckAt)
          );
          expect(precheckBranch).toContain("lookupStopClaimStatus");
          expect(precheckBranch).toContain('!== "confirming"');
          expect(precheckBranch).toContain("alreadySettled()");
          expect(precheckBranch).toContain("finishConfirmingStop");
          expect(precheckBranch).not.toContain('.from("sms_opt_outs")');
          const notAStopAt = normal.indexOf('=== "not_a_stop"');
          expect(notAStopAt).toBeGreaterThan(-1);
          const decideBranch = normal.slice(notAStopAt, normal.indexOf("} else {", notAStopAt));
          expect(decideBranch).toContain("lookupStopClaimStatus");
          expect(decideBranch).toContain('!== "confirming"');
          expect(decideBranch).toContain("alreadySettled()");
          expect(decideBranch).toContain("finishConfirmingStop");
          expect(decideBranch).not.toContain("enqueued: true");
          // A confirming claim means the stop decision is already
          // committed, but the opt-out may never have been written (the
          // first attempt crashed after the CAS and before persist). A
          // redelivery that re-decides not_a_stop must still write the
          // opt-out, or the stop is settled done with no opt-out on
          // file. persistExplicitStop takes a committedStop option that
          // skips the not_a_stop early return, and the resume passes it.
          expect(persistFn).toContain("committedStop");
          expect(persistFn).toContain('dnc === "not_a_stop" && !opts?.committedStop');
          expect(persistFn).toContain('dnc === "not_a_stop" ? "local" : dnc');
          expect(normal).toContain("finishConfirmingStop(undefined, true)");
        }
      },
      {
        name: "ADvqV: the takeover adopts the stale row and the sweep never replays it",
        assert: ({ normal, guard }) => {
          // Bugbot (ADvqV): a stale claimed row was ignored by the
          // guard and never finished, so the sweep later replayed it.
          // The guard captures a stale claimed or confirming row whose
          // text matches as the takeover candidate (the newest one
          // wins), and the claim flow adopts it with a conditional
          // update on id plus old status and claim time, rewriting its
          // event id and refreshing its claim time, so the claim insert
          // hits 23505 on the adopted row and the verdict drives it to
          // its final state. There is exactly one row per event and the
          // sweep never replays it.
          expect(guard).toContain("takeoverCandidate");
          expect(guard).toContain('status === "claimed"');
          expect(guard).toContain('status === "confirming"');
          expect(guard).toContain("incoming.atMs - r.atMs > STALE_CLAIMED_TAKEOVER_MS");
          expect(guard).toContain("normalizeSmsFingerprint");
          const takeoverAt = normal.indexOf("takeoverCandidate");
          expect(takeoverAt).toBeGreaterThan(-1);
          const claimAt = normal.indexOf('status: "claimed"');
          expect(claimAt).toBeGreaterThan(-1);
          expect(takeoverAt).toBeLessThan(claimAt);
          const takeover = normal.slice(takeoverAt, claimAt);
          expect(takeover).toContain('.from("sms_inbound_jobs")');
          expect(takeover).toContain(".update({");
          expect(takeover).toContain("telnyx_event_id: eventId");
          expect(takeover).toContain('.eq("id", takeoverCandidate.id)');
          expect(takeover).toContain('.eq("status", takeoverCandidate.status)');
          expect(takeover).toContain('.eq("created_at", takeoverCandidate.createdAt)');
          expect(takeover).toContain("created_at: new Date().toISOString()");
          // The claim is still the only job insert that creates a
          // claimed row on this path. (Round 8 added a second insert
          // in this block: the takeover fallback's duplicate-suppressed
          // audit row, a done row with suppress_reply for a suppressed
          // duplicate delivery, not a claim row.)
          expect(normal.match(/status: "claimed"/g)?.length ?? 0).toBe(1);
        }
      },
      {
        name: "ADvqX: the sweep always moves stale claimed rows to pending",
        assert: ({ reclaimSql }) => {
          // Bugbot (ADvqX): the sweep settled a stale claimed job to
          // done whenever ANY opt-out row existed for the sender, so an
          // old stop dropped a wants_human or not_now text with no
          // owner alert. The sweep now ALWAYS moves stale claimed rows
          // to pending so the worker classifies them, and never closes
          // them based on a per-sender opt-out row. A stale confirming
          // row always returns to pending too.
          expect(reclaimSql).not.toContain("sms_opt_outs");
          expect(reclaimSql).not.toContain("status = 'done'");
          expect(reclaimSql).toContain("status = 'claimed'");
          expect(reclaimSql).toContain("status = 'confirming'");
          expect(reclaimSql).toContain("status = 'pending'");
          expect(reclaimSql).toContain("created_at < now() - p_stale");
          // The signature and the grant are unchanged.
          expect(reclaimSql).toContain(
            "sms_reclaim_stale_processing_jobs(p_stale interval default interval '15 minutes')"
          );
          expect(reclaimSql).toContain(
            "grant execute on function sms_reclaim_stale_processing_jobs(interval) to service_role"
          );
        }
      },
      {
        name: "ACpyo: a 503 on the confirmation send is retried, not short-circuited",
        assert: ({ normal }) => {
          // lupe (ACpyo): after a 503 on the confirmation send, the
          // redelivery must resend, not return already-settled. The
          // claim is still confirming (it only moves to done after the
          // send), so the redelivery's zero-row branch falls through
          // to the persist and the send. The stop branch resumes a
          // confirming claim through the same shared
          // finishConfirmingStop the not_a_stop paths use, so there is
          // still exactly one send call site and the 503 confirmation
          // retry resends under the same per-event idempotency key. A
          // failed resend returns 503 so Telnyx redelivers again.
          const stopAt = normal.indexOf('settleStopClaim("confirming", "claimed")');
          expect(stopAt).toBeGreaterThan(-1);
          const stopBranch = normal.slice(stopAt);
          expect(stopBranch).toContain("lookupStopClaimStatus");
          expect(stopBranch).toContain('!== "confirming"');
          expect(normal).toContain("finishConfirmingStop(decidedDnc)");
          expect(normal.match(/sendOperationalSms/g)?.length ?? 0).toBe(1);
          expect(stopBranch).toContain("idempotencyKey: stopReplyIdem");
          const sendAt = stopBranch.indexOf("idempotencyKey: stopReplyIdem");
          const doneAt = stopBranch.indexOf('settleStopClaim("done", "confirming")');
          expect(sendAt).toBeGreaterThan(-1);
          expect(doneAt).toBeGreaterThan(-1);
          expect(sendAt).toBeLessThan(doneAt);
          expect(stopBranch).toContain('error: "compliance_reply_failed"');
          expect(stopBranch).toContain("status: 503");
        }
      }
    ];

    it.each(cases)("$name", ({ assert }) => assert(round7Blocks()));
  });

  describe("explicit-stop claim recovery (round 8)", () => {
    // Round 8 fixes the two gaps round 7 left open. Item 1 (c7AEN-6):
    // the takeover candidate lookup never matched a stale row, because
    // the duplicate guard only loads rows newer than
    // STALE_CLAIMED_TAKEOVER_MS while takeover needs a row older than
    // that same threshold; and a lost takeover compare-and-set still
    // inserted a second job. Item 2 (c7AEN-9): the confirming resume
    // re-ran the classifier/decide, which could return not_a_stop (and
    // alert the owner) while the stop was already committed, and never
    // applied the DNC flag. One table-driven test covers both.
    function round8Blocks() {
      const inbound = readFileSync(
        join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
        "utf8"
      );
      const normal = inbound.slice(
        inbound.indexOf("Deterministic explicit-stop precedence"),
        inbound.indexOf("Safe Mode could not forward. Store the stop")
      );
      const guard = inbound.slice(
        inbound.indexOf("Duplicate-delivery guard:"),
        inbound.indexOf("Deterministic explicit-stop precedence")
      );
      const persistFn = inbound.slice(
        inbound.indexOf("async function persistExplicitStop"),
        inbound.indexOf("if (isStopKeyword(bodyNorm))")
      );
      return { inbound, normal, guard, persistFn };
    }

    const cases: Array<{ name: string; assert: (b: ReturnType<typeof round8Blocks>) => void }> = [
      {
        name: "c7AEN-6: the takeover candidate lookup includes stale rows",
        assert: ({ guard }) => {
          // Bugbot (c7AEN-6): the duplicate lookup only loads rows
          // newer than STALE_CLAIMED_TAKEOVER_MS, while takeover needs
          // a claimed or confirming row older than that same threshold,
          // so the takeover candidate is never set and an orphaned
          // explicit-stop row is never adopted. The guard now queries
          // stale rows separately: claimed or confirming rows for this
          // sender older than the threshold, newest first, matched by
          // text fingerprint, and the newest match becomes the
          // takeover candidate.
          const staleAt = guard.indexOf("Stale takeover lookup");
          expect(staleAt).toBeGreaterThan(-1);
          const staleQuery = guard.slice(staleAt);
          expect(staleQuery).toContain('.in("status", ["claimed", "confirming"])');
          expect(staleQuery).toMatch(/\.lt\(\s*"created_at"/);
          expect(staleQuery).toContain("STALE_CLAIMED_TAKEOVER_MS");
          expect(staleQuery).toContain("normalizeSmsFingerprint");
          expect(staleQuery).toContain("takeoverCandidate = {");
          // The stale query is newest-first and takes the first text
          // match, so a newer stale row for a different text does not
          // hide an older matching one.
          expect(staleQuery).toContain('.order("created_at", { ascending: false })');
          expect(staleQuery).toContain(".limit(8)");
          expect(staleQuery).toContain("for (const staleRow of");
        }
      },
      {
        name: "c7AEN-6: a zero-row takeover update re-reads and falls back to the duplicate path, never inserts",
        assert: ({ normal }) => {
          // Bugbot (c7AEN-6): the takeover conditional update ignored
          // a zero-row result, so a lost compare-and-set still
          // inserted another job. The takeover now reads the updated
          // rows; on zero rows it re-reads the candidate row by id and
          // falls back to the duplicate path (a suppressed done-state
          // audit row for this event and a 200 duplicate-suppressed
          // response), never inserting a second claim row.
          const takeoverAt = normal.indexOf("takeoverCandidate");
          expect(takeoverAt).toBeGreaterThan(-1);
          const claimAt = normal.indexOf('status: "claimed"');
          expect(claimAt).toBeGreaterThan(-1);
          const takeover = normal.slice(takeoverAt, claimAt);
          expect(takeover).toContain('.select("id")');
          expect(takeover).toContain("length === 0");
          // The zero-row branch re-reads the candidate row by id.
          expect(takeover).toContain('.eq("id", takeoverCandidate.id)');
          expect(takeover).toContain(".maybeSingle()");
          // And falls back to the duplicate path, not the claim insert.
          expect(takeover).toContain('path: "duplicate_suppressed"');
          expect(takeover).toContain('status: "done"');
          expect(takeover).toContain("suppress_reply: true");
          // The claim insert is still the only insert that creates a
          // claimed row on this path.
          expect(normal.match(/status: "claimed"/g)?.length ?? 0).toBe(1);
        }
      },
      {
        name: "c7AEN-9: a committed resume never re-decides, applies the DNC flag directly, and fires no owner alert",
        assert: ({ normal, persistFn }) => {
          // Bugbot (c7AEN-9): the confirming resume re-ran
          // decideExplicitStopDnc. When that returned not_a_stop,
          // committedStop still wrote the carrier opt-out and sent the
          // confirmation, but the re-decide could alert the owner and
          // never applied the DNC flag, so the job closed with SMS
          // opted out and follow-ups still active. A committed stop
          // must not re-run the classifier/decide at all: the
          // serialized verdict is final, so the resume applies the DNC
          // flag directly and idempotently, writes the carrier
          // opt-out, sends the one confirmation under the same idem
          // key, settles done, and never fires an owner alert on
          // resume.
          const committedAt = persistFn.indexOf("must not re-run the classifier/decide");
          expect(committedAt).toBeGreaterThan(-1);
          const committedBranch = persistFn.slice(
            committedAt,
            persistFn.indexOf("} else {", committedAt)
          );
          expect(committedBranch).toContain("applyDoNotContact");
          expect(committedBranch).not.toContain("decideExplicitStopDnc");
          expect(committedBranch).not.toContain("insertDashboardNotice");
          expect(committedBranch).not.toContain("postDoNotContactReview");
          // A failed flag write still 503s so Telnyx redelivers and
          // the resume retries the flag.
          expect(committedBranch).toContain('error: "dnc_persist_failed"');
          expect(committedBranch).toContain("status: 503");
          // The resume still goes through the one shared
          // finishConfirmingStop, so there is still exactly one
          // confirmation send site.
          expect(normal).toContain("finishConfirmingStop(undefined, true)");
          expect(normal.match(/sendOperationalSms/g)?.length ?? 0).toBe(1);
        }
      }
    ];

    it.each(cases)("$name", ({ assert }) => assert(round8Blocks()));
  });


  it("the flow opt-out writes the same owner notice as the webhook stop path (3p-)", () => {
    // writeFlowPlatformOptOut stores the carrier opt-out and the flag
    // but never told the owner. It must write the dashboard notice
    // through the same shared helper the webhook stop path uses, after
    // the flag is applied.
    const worker = readFileSync(
      join(ROOT, "supabase/functions/ai-flow-worker/index.ts"),
      "utf8"
    );
    expect(worker).toContain("insertDashboardNotice");
    const fn = worker.slice(
      worker.indexOf("async function writeFlowPlatformOptOut"),
      worker.indexOf("Dashboard row when the platform intent could not be settled.")
    );
    const applyAt = fn.indexOf("applyDoNotContact");
    const noticeAt = fn.indexOf("insertDashboardNotice");
    expect(applyAt).toBeGreaterThan(-1);
    expect(noticeAt).toBeGreaterThan(-1);
    expect(noticeAt).toBeGreaterThan(applyAt);
  });

  
  it("a failed stop claim fails closed with 500 before deciding (AAuhk)", () => {
    // A non-unique error inserting the explicit-stop claim must return
    // 500 before deciding, writing the opt-out, or sending a
    // confirmation, so Telnyx redelivers and the duplicate guard sees
    // the next attempt. Only the 23505 (row already exists) case
    // proceeds to the decide.
    const inbound = readFileSync(
      join(ROOT, "supabase/functions/telnyx-sms-inbound/index.ts"),
      "utf8"
    );
    const normal = inbound.slice(
      inbound.indexOf("Deterministic explicit-stop precedence"),
      inbound.indexOf("Safe Mode could not forward. Store the stop")
    );
    const claimErrAt = normal.indexOf("stopClaimErr");
    expect(claimErrAt).toBeGreaterThan(-1);
    const errBlock = normal.slice(
      claimErrAt,
      normal.indexOf("decideExplicitStopDnc(stopText)", claimErrAt)
    );
    expect(errBlock).toContain("23505");
    expect(errBlock).toContain("status: 500");
    expect(errBlock).toContain('error: "explicit_stop_claim_failed"');
  });

  
  
  });
