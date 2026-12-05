/**
 * Meta Conversion Leads outbox drain (src/lib/meta/capi-drain.ts):
 * batch claim, per-business connection gating, identifier resolution
 * through lead_submissions, terminal-state bookkeeping, and retry/expiry.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...a: unknown[]) => defaultClientSpy(...a)
}));

const infoSpy = vi.fn();
const warnSpy = vi.fn();
vi.mock("@/lib/logger", () => ({
  logger: {
    info: (...a: unknown[]) => infoSpy(...a),
    warn: (...a: unknown[]) => warnSpy(...a)
  }
}));

const getMetaConnection = vi.fn();
const getActiveMetaConnectionByPageId = vi.fn();
vi.mock("@/lib/db/meta-connections", () => ({
  getMetaConnection: (...a: unknown[]) => getMetaConnection(...a),
  getActiveMetaConnectionByPageId: (...a: unknown[]) =>
    getActiveMetaConnectionByPageId(...a)
}));

const getMetaLeadgenInboxRowByLeadgenId = vi.fn();
vi.mock("@/lib/db/meta-leadgen-inbox", () => ({
  getMetaLeadgenInboxRowByLeadgenId: (...a: unknown[]) =>
    getMetaLeadgenInboxRowByLeadgenId(...a)
}));

const buildConversionLeadBody = vi.fn();
const sendConversionLeadBody = vi.fn();
vi.mock("@/lib/meta/capi", () => ({
  CAPI_EVENT_MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
  buildConversionLeadBody: (...a: unknown[]) => buildConversionLeadBody(...a),
  sendConversionLeadBody: (...a: unknown[]) => sendConversionLeadBody(...a)
}));

const systemLogSpy = vi.fn();
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: (...a: unknown[]) => systemLogSpy(...a)
}));

import {
  CAPI_DRAIN_BATCH,
  CAPI_EXPIRE_BATCH,
  CAPI_MAX_ATTEMPTS,
  CAPI_NOT_READY_BACKOFF_MS,
  CAPI_READ_BACKOFF_MS,
  CAPI_UPLOAD_BACKOFF_BASE_MS,
  CAPI_UPLOAD_BACKOFF_CAP_ATTEMPT,
  CAPI_UPLOAD_BACKOFF_CAP_MS,
  drainMetaCapiEvents
} from "@/lib/meta/capi-drain";

const REOPEN_BATCH = 200;
const SKIP_NO_LEAD = "no meta lead identifiers for this contact";
const SKIP_NO_HASH = "no hashable email or phone";

const BIZ = "00000000-0000-0000-0000-000000000001";
const OTHER_BIZ = "00000000-0000-0000-0000-000000000002";

const READY_CONNECTION = {
  status: "active",
  is_active: true,
  capi_enabled: true,
  dataset_id: "ds-1",
  pageToken: "page-tok",
  // A real MetaConnectionRow always carries its business: the drain
  // scopes the Page lookup by business_id, so the fixture must too.
  business_id: BIZ
};

function outboxRow(over: Record<string, unknown> = {}) {
  return {
    id: "evt-1",
    business_id: BIZ,
    contact_e164: "+16025551234",
    event_name: "Booked",
    event_time: new Date().toISOString(),
    dedupe_key: "ce:1",
    attempts: 0,
    ...over
  };
}

type Scripted = { data?: unknown; error?: unknown };

/**
 * Scripted db keyed by TABLE: each terminal consumes the next result from
 * that table's queue. Updates are recorded (table meta_capi_events).
 */
function makeDb(queues: Record<string, Scripted[]>) {
  const updates: Array<{ id: unknown; fields: Record<string, unknown> }> = [];
  const idx: Record<string, number> = {};
  const next = (table: string): Scripted => {
    const queue = queues[table] ?? [];
    const i = (idx[table] = (idx[table] ?? 0) + 1) - 1;
    return queue[i] ?? { data: null, error: null };
  };
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const from = (table: string) => {
    let pendingUpdate: Record<string, unknown> | null = null;
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "in", "not", "lt", "or", "order", "limit"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["update"] = (fields: Record<string, unknown>) => {
      pendingUpdate = fields;
      return builder;
    };
    builder["eq"] = (column: string, value: unknown) => {
      if (pendingUpdate && column === "id") {
        updates.push({ id: value, fields: pendingUpdate });
      }
      return builder;
    };
    builder["maybeSingle"] = async () => next(table);
    builder["then"] = (resolve: (v: unknown) => unknown) => {
      // An awaited update resolves its own scripted result stream.
      if (pendingUpdate) {
        return Promise.resolve(next(`${table}:update`)).then(resolve);
      }
      return Promise.resolve(next(table)).then(resolve);
    };
    return builder;
  };
  const rpc = async (fn: string, args: unknown) => {
    calls.push({ table: "rpc", name: fn, args: [args] });
    return next(`rpc:${fn}`);
  };
  return { db: { from, rpc }, updates, calls };
}

function expectNextAttempt(
  fields: Record<string, unknown>,
  backoffMs: number,
  before: number,
  after: number
) {
  const next = Date.parse(String(fields.next_attempt_at));
  expect(next).toBeGreaterThanOrEqual(before + backoffMs);
  expect(next).toBeLessThanOrEqual(after + backoffMs);
}

/**
 * The standard outbox scripts for one drain tick over `rows`: stale
 * reclaim, the expiry pass, the fair claim (returns the rows), and any
 * extra scripted markRow results.
 */
function outboxQueues(
  rows: Array<Record<string, unknown>>,
  markRowResults: Scripted[] = [],
  extras: Record<string, Scripted[]> = {}
) {
  return {
    "meta_capi_events:update": [
      { data: null, error: null }, // stale-claim reclaim
      ...markRowResults
    ],
    "rpc:expire_stale_meta_capi_events": [{ data: 0, error: null }],
    "rpc:claim_meta_capi_events": [{ data: rows, error: null }],
    ...extras
  };
}

beforeEach(() => {
  defaultClientSpy.mockReset();
  infoSpy.mockReset();
  warnSpy.mockReset();
  getMetaConnection.mockReset();
  getActiveMetaConnectionByPageId.mockReset().mockResolvedValue(null);
  getMetaLeadgenInboxRowByLeadgenId.mockReset().mockResolvedValue(null);
  buildConversionLeadBody.mockReset();
  sendConversionLeadBody.mockReset();
  systemLogSpy.mockReset();
});

describe("drainMetaCapiEvents", () => {
  it("sends a resolvable row and marks it sent", async () => {
    const { db, updates, calls } = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [
        { data: { alias_e164s: ["+16025550000"], email: "jane@x.co" }, error: null }
      ],
      lead_submissions: [
        { data: { leadgen_id: "1993202861289031", email: "jane@x.co" }, error: null }
      ]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue('{"data":[…]}');
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

    const before = Date.now();
    const summary = await drainMetaCapiEvents(db as never);
    const after = Date.now();
    expect(summary).toMatchObject({ claimed: 1, sent: 1, skipped: 0, failed: 0 });
    const claim = calls.find((c) => c.name === "claim_meta_capi_events");
    const expire = calls.find((c) => c.name === "expire_stale_meta_capi_events");
    const claimArgs = claim?.args[0] as {
      p_limit: number;
      p_now: string;
      p_min_event_time: string;
    };
    const expireArgs = expire?.args[0] as { p_min_event_time: string; p_limit: number };
    expect(claimArgs.p_limit).toBe(CAPI_DRAIN_BATCH);
    expect(expireArgs.p_limit).toBe(CAPI_EXPIRE_BATCH);
    expect(claimArgs.p_min_event_time).toBe(expireArgs.p_min_event_time);
    const windowMs =
      Date.parse(claimArgs.p_now) - Date.parse(claimArgs.p_min_event_time);
    expect(windowMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(Date.parse(claimArgs.p_now)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(claimArgs.p_now)).toBeLessThanOrEqual(after);
    expect(buildConversionLeadBody).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "Booked",
        eventId: "ce:1",
        leadgenId: "1993202861289031",
        email: "jane@x.co",
        phoneE164: "+16025551234"
      })
    );
    expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-1", "page-tok", '{"data":[…]}');
    expect(updates).toEqual([
      {
        id: "evt-1",
        fields: expect.objectContaining({
          status: "sent",
          last_error: null,
          next_attempt_at: null
        })
      }
    ]);
    // sent > 0 → summary log.
    expect(infoSpy).toHaveBeenCalled();
  });

  it("counts an expiry pass and treats an empty or non-array claim as nothing to do", async () => {
    const expired = makeDb({
      "meta_capi_events:update": [{ data: null, error: null }],
      "rpc:expire_stale_meta_capi_events": [{ data: 4, error: null }],
      "rpc:claim_meta_capi_events": [{ data: [], error: null }]
    });
    expect(await drainMetaCapiEvents(expired.db as never)).toMatchObject({
      claimed: 0,
      expired: 4,
      sent: 0,
      reopened: 0
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: events expired outside Meta's 7-day window",
      expect.objectContaining({ expired: 4 })
    );
    expect(systemLogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ event: "meta_capi_events_expired", level: "warn" })
    );

    // A null claim payload reads as zero rows, and a non-numeric expire
    // count does not invent expirations.
    const nullClaim = makeDb({
      "meta_capi_events:update": [{ data: null, error: null }],
      "rpc:expire_stale_meta_capi_events": [{ data: null, error: null }],
      "rpc:claim_meta_capi_events": [{ data: null, error: null }]
    });
    expect(await drainMetaCapiEvents(nullClaim.db as never)).toMatchObject({
      claimed: 0,
      expired: 0
    });
    expect(getMetaConnection).not.toHaveBeenCalled();
  });

  it("keeps claiming when the expiry pass fails", async () => {
    const { db } = makeDb({
      ...outboxQueues(
        [outboxRow()],
        [],
        {
          "rpc:expire_stale_meta_capi_events": [
            { data: null, error: { message: "expire down" } }
          ]
        }
      ),
      contacts: [{ data: null, error: null }],
      lead_submissions: [
        { data: { leadgen_id: "1993202861289031", email: null }, error: null }
      ]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary).toMatchObject({ claimed: 1, sent: 1, expired: 0 });
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: expire pass failed",
      expect.objectContaining({ error: "expire down" })
    );
  });

  it("survives reclaim and claim errors (warn + empty summary)", async () => {
    const claimErr = makeDb({
      "meta_capi_events:update": [
        { data: null, error: { message: "reclaim down" } }
      ],
      "rpc:expire_stale_meta_capi_events": [{ data: 2, error: null }],
      "rpc:claim_meta_capi_events": [{ data: null, error: { message: "claim down" } }]
    });
    expect(await drainMetaCapiEvents(claimErr.db as never)).toMatchObject({
      claimed: 0,
      expired: 2
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: stale-claim reclaim failed",
      expect.objectContaining({ error: "reclaim down" })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: claim failed",
      expect.objectContaining({ error: "claim down" })
    );
  });

  it("expires rows older than the 7-day window before any lookup", async () => {
    const { db, updates } = makeDb(
      outboxQueues([
        outboxRow({ event_time: new Date(Date.now() - 8 * 24 * 3600e3).toISOString() })
      ])
    );
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary.expired).toBe(1);
    expect(updates[0].fields.status).toBe("expired");
    expect(buildConversionLeadBody).not.toHaveBeenCalled();
  });

  it("defers (stays pending, attempts untouched) on every not-CAPI-ready connection shape", async () => {
    const badConnections = [
      null,
      { ...READY_CONNECTION, dataset_id: null },
      { ...READY_CONNECTION, capi_enabled: false },
      { ...READY_CONNECTION, is_active: false },
      { ...READY_CONNECTION, status: "pending" },
      { ...READY_CONNECTION, pageToken: null }
    ];
    for (const connection of badConnections) {
      getMetaConnection.mockReset().mockResolvedValue(connection);
      const before = Date.now();
      const { db, updates } = makeDb({
        ...outboxQueues([outboxRow()])
      });
      const summary = await drainMetaCapiEvents(db as never);
      const after = Date.now();
      // Paused/mid-reconnect states are often temporary: the row must stay
      // pending (no terminal status, no attempt burned) so a re-enabled
      // connection inside the 7-day window still gets the event. The next
      // attempt is pushed out so this row cannot win the following tick.
      expect(summary.deferred, JSON.stringify(connection)).toBe(1);
      expect(summary.skipped, JSON.stringify(connection)).toBe(0);
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        claimed_at: null,
        last_error: "no capi-ready meta connection"
      });
      expect(updates[0].fields).not.toHaveProperty("attempts");
      expectNextAttempt(updates[0].fields, CAPI_NOT_READY_BACKOFF_MS, before, after);
    }

    // A throwing connection lookup degrades to the same deferral, Error
    // and non-Error rejections both.
    getMetaConnection.mockReset().mockRejectedValue(new Error("conn down"));
    const { db } = makeDb({
      ...outboxQueues([outboxRow()])
    });
    expect((await drainMetaCapiEvents(db as never)).deferred).toBe(1);
    expect(warnSpy).toHaveBeenCalled();

    getMetaConnection.mockReset().mockRejectedValue("conn string boom");
    const stringy = makeDb({
      ...outboxQueues([outboxRow()])
    });
    expect((await drainMetaCapiEvents(stringy.db as never)).deferred).toBe(1);
  });

  it("defers with a stringified error when the payload builder throws a non-Error", async () => {
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockImplementation(() => {
      throw "build boom";
    });
    const before = Date.now();
    const { db, updates } = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    expect((await drainMetaCapiEvents(db as never)).deferred).toBe(1);
    const after = Date.now();
    expect(updates[0].fields).toMatchObject({
      status: "pending",
      claimed_at: null,
      last_error: "build boom"
    });
    expectNextAttempt(updates[0].fields, CAPI_READ_BACKOFF_MS, before, after);
  });

  it("reopens historical identifier skips that are still inside the 7-day window", async () => {
    const before = Date.now();
    const { db, calls } = makeDb({
      "meta_capi_events:update": [{ data: null, error: null }],
      "rpc:expire_stale_meta_capi_events": [{ data: 0, error: null }],
      "rpc:reopen_skipped_meta_capi_events": [{ data: 5, error: null }],
      "rpc:claim_meta_capi_events": [{ data: [], error: null }]
    });
    const summary = await drainMetaCapiEvents(db as never);
    const after = Date.now();
    expect(summary.reopened).toBe(5);
    const reopen = calls.find((c) => c.name === "reopen_skipped_meta_capi_events");
    const args = reopen?.args[0] as {
      p_limit: number;
      p_last_error: string;
      p_min_event_time: string;
    };
    expect(args.p_limit).toBe(REOPEN_BATCH);
    expect(args.p_last_error).toBe(SKIP_NO_LEAD);
    const age = Date.parse(new Date(before).toISOString()) - Date.parse(args.p_min_event_time);
    expect(age).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000 - 2000);
    expect(Date.parse(args.p_min_event_time)).toBeLessThanOrEqual(after);
    expect(systemLogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ event: "meta_capi_events_reopened", level: "info" })
    );

    systemLogSpy.mockClear();
    const failed = makeDb({
      "meta_capi_events:update": [{ data: null, error: null }],
      "rpc:expire_stale_meta_capi_events": [{ data: 0, error: null }],
      "rpc:reopen_skipped_meta_capi_events": [{ data: null, error: { message: "reopen down" } }],
      "rpc:claim_meta_capi_events": [{ data: [], error: null }]
    });
    expect((await drainMetaCapiEvents(failed.db as never)).reopened).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: reopen pass failed",
      expect.objectContaining({ error: "reopen down" })
    );
  });

  it("skips a contact that has no hashable phone, email, or lead id", async () => {
    const { db, updates } = makeDb({
      ...outboxQueues([outboxRow({ contact_e164: "not-a-phone" })]),
      contacts: [{ data: { alias_e164s: [""], email: "  ", customer_e164: "" }, error: null }],
      lead_submissions: [{ data: null, error: null }]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue(null);
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary.skipped).toBe(1);
    expect(updates[0].fields.last_error).toBe(SKIP_NO_HASH);
    expect(buildConversionLeadBody).toHaveBeenCalledWith(
      expect.objectContaining({ leadgenId: null, email: null, phoneE164: null })
    );
  });

  it("sends a hashed email and phone when the lead has no leadgen id", async () => {
    const { db, updates } = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: { alias_e164s: null, email: "jane@x.co" }, error: null }],
      lead_submissions: [
        { data: null, error: null }, // by phone: none
        { data: null, error: null } // by email: none
      ]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary).toMatchObject({ sent: 1, skipped: 0 });
    expect(buildConversionLeadBody).toHaveBeenCalledWith(
      expect.objectContaining({
        leadgenId: null,
        email: "jane@x.co",
        phoneE164: "+16025551234"
      })
    );
    expect(updates[0].fields.status).toBe("sent");
    expect(systemLogSpy).not.toHaveBeenCalled();
  });

  it("resolves an ALIAS-stored contact number onto the surviving profile's phones", async () => {
    // The outbox holds a merged-away alias; the contact row is keyed on a
    // different primary. The submission join must search primary + aliases.
    const { db, calls } = makeDb({
      ...outboxQueues([outboxRow({ contact_e164: "+16025550000" })]),
      contacts: [
        {
          data: {
            customer_e164: "+16025551234",
            alias_e164s: ["+16025550000", ""],
            email: null
          },
          error: null
        }
      ],
      lead_submissions: [
        { data: { leadgen_id: "1993202861289031", email: null }, error: null }
      ]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    expect((await drainMetaCapiEvents(db as never)).sent).toBe(1);
    // Alias-aware contact lookup + the widened phone IN() list.
    const orCall = calls.find((c) => c.table === "contacts" && c.name === "or")!;
    expect(orCall.args[0]).toBe(
      "customer_e164.eq.+16025550000,alias_e164s.cs.{+16025550000}"
    );
    const inCall = calls.find(
      (c) => c.table === "lead_submissions" && c.name === "in"
    )!;
    expect(inCall.args).toEqual([
      "phone_e164",
      ["+16025550000", "+16025551234"]
    ]);
  });

  it("resolves through the email fallback and skips when the contact has no email", async () => {
    // Email fallback hit.
    const viaEmail = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: { alias_e164s: null, email: "Jane@X.co" }, error: null }],
      lead_submissions: [
        { data: null, error: null }, // by phone: none
        { data: { leadgen_id: "1993202861289031", email: null }, error: null }
      ]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    expect((await drainMetaCapiEvents(viaEmail.db as never)).sent).toBe(1);
    expect(buildConversionLeadBody).toHaveBeenCalledWith(
      expect.objectContaining({
        leadgenId: "1993202861289031",
        email: "jane@x.co",
        phoneE164: "+16025551234"
      })
    );

    // The form email wins over the contact email, and a non-dialable outbox
    // number falls back to the contact's primary.
    buildConversionLeadBody.mockClear();
    const formEmail = makeDb({
      ...outboxQueues([outboxRow({ contact_e164: "not-a-phone" })]),
      contacts: [
        {
          data: { alias_e164s: [""], email: "other@x.co", customer_e164: "+16025550099" },
          error: null
        }
      ],
      lead_submissions: [
        { data: null, error: null },
        { data: { leadgen_id: "1993202861289031", email: "  Lead@X.co  " }, error: null }
      ]
    });
    expect((await drainMetaCapiEvents(formEmail.db as never)).sent).toBe(1);
    expect(buildConversionLeadBody).toHaveBeenCalledWith(
      expect.objectContaining({
        leadgenId: "1993202861289031",
        email: "lead@x.co",
        phoneE164: "+16025550099"
      })
    );

    // Contact row missing entirely → no aliases, no email → phone miss ends it.
    buildConversionLeadBody.mockReset();
    const noContact = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: null, error: null }]
    });
    expect((await drainMetaCapiEvents(noContact.db as never)).skipped).toBe(1);

    // Contact present but emailless → the email fallback is skipped too.
    const noEmail = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: { alias_e164s: null, email: null }, error: null }],
      lead_submissions: [{ data: null, error: null }]
    });
    expect((await drainMetaCapiEvents(noEmail.db as never)).skipped).toBe(1);
  });

  it("skips when the builder finds no usable identifier in the submission", async () => {
    const { db, updates } = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "bad", email: null }, error: null }]
    });
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue(null);
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary.skipped).toBe(1);
    expect(updates[0].fields.status).toBe("skipped");
    expect(updates[0].fields.last_error).toBe(SKIP_NO_HASH);
    expect(systemLogSpy).toHaveBeenCalledWith(
      expect.objectContaining({ event: "meta_capi_events_skipped", level: "info" })
    );
  });

  it("defers on identifier-resolution read errors (transient), keeping the row pending", async () => {
    for (const scripts of [
      // by-phone query error
      { contacts: [{ data: null, error: null }], lead_submissions: [{ data: null, error: { message: "phone read down" } }] },
      // by-email query error
      {
        contacts: [{ data: { alias_e164s: null, email: "j@x.co" }, error: null }],
        lead_submissions: [
          { data: null, error: null },
          { data: null, error: { message: "email read down" } }
        ]
      }
    ]) {
      getMetaConnection.mockReset().mockResolvedValue(READY_CONNECTION);
      const before = Date.now();
      const { db, updates } = makeDb({
        ...outboxQueues([outboxRow()]),
        ...scripts
      });
      const summary = await drainMetaCapiEvents(db as never);
      const after = Date.now();
      expect(summary.deferred).toBe(1);
      // The claim is released (back to pending) WITHOUT burning an upload
      // attempt, flaky reads must never eat the Graph retry budget.
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        claimed_at: null,
        last_error: expect.stringContaining("read down")
      });
      expect(updates[0].fields).not.toHaveProperty("attempts");
      expectNextAttempt(updates[0].fields, CAPI_READ_BACKOFF_MS, before, after);
    }
  });

  it("retries transient send failures, then marks failed at the attempt cap", async () => {
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockRejectedValue(new Error("graph 500"));

    const before = Date.now();
    const retried = makeDb({
      ...outboxQueues([outboxRow({ attempts: 0 })]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    const first = await drainMetaCapiEvents(retried.db as never);
    const after = Date.now();
    expect(first.deferred).toBe(1);
    expect(retried.updates[0].fields).toMatchObject({
      status: "pending",
      claimed_at: null,
      attempts: 1,
      last_error: "graph 500"
    });
    expectNextAttempt(
      retried.updates[0].fields,
      CAPI_UPLOAD_BACKOFF_BASE_MS,
      before,
      after
    );

    const backedOff = makeDb({
      ...outboxQueues([outboxRow({ attempts: CAPI_UPLOAD_BACKOFF_CAP_ATTEMPT - 1 })]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    const beforeCap = Date.now();
    const cappedWait = await drainMetaCapiEvents(backedOff.db as never);
    const afterCap = Date.now();
    expect(cappedWait.deferred).toBe(1);
    expect(backedOff.updates[0].fields).toMatchObject({
      status: "pending",
      attempts: CAPI_UPLOAD_BACKOFF_CAP_ATTEMPT
    });
    expectNextAttempt(
      backedOff.updates[0].fields,
      CAPI_UPLOAD_BACKOFF_CAP_MS,
      beforeCap,
      afterCap
    );

    const capped = makeDb({
      ...outboxQueues([outboxRow({ attempts: CAPI_MAX_ATTEMPTS - 1 })]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    const last = await drainMetaCapiEvents(capped.db as never);
    expect(last.failed).toBe(1);
    expect(capped.updates[0].fields).toMatchObject({
      status: "failed",
      attempts: CAPI_MAX_ATTEMPTS,
      next_attempt_at: null
    });
    expect(infoSpy).toHaveBeenCalled(); // failed > 0 also logs the summary
  });

  it("substitutes now for an unparseable event_time and logs failed row updates", async () => {
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    const before = Date.now();
    const { db } = makeDb({
      // markRow's awaited update result (after reclaim + claim): an error
      // → warn branch; the row stays `sending` until the stale reclaim.
      ...outboxQueues(
        [outboxRow({ event_time: "not-a-date" })],
        [{ data: null, error: { message: "update down" } }]
      ),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    const summary = await drainMetaCapiEvents(db as never);
    expect(summary.sent).toBe(1);
    const input = buildConversionLeadBody.mock.calls[0][0] as { eventTimeMs: number };
    expect(input.eventTimeMs).toBeGreaterThanOrEqual(before);
    expect(warnSpy).toHaveBeenCalledWith(
      "meta capi drain: row update failed",
      expect.objectContaining({ id: "evt-1" })
    );
  });

  it("stringifies non-Error failures and uses the default client when none is injected", async () => {
    getMetaConnection.mockResolvedValue(READY_CONNECTION);
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockRejectedValue("string boom");
    const { db, updates } = makeDb({
      ...outboxQueues([outboxRow()]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [{ data: { leadgen_id: "1993202861289031", email: null }, error: null }]
    });
    defaultClientSpy.mockResolvedValue(db);
    const summary = await drainMetaCapiEvents();
    expect(summary.deferred).toBe(1);
    expect(updates[0].fields.last_error).toBe("string boom");
  });

  it("still sends a ready tenant when an unready row shares the claimed batch", async () => {
    const before = Date.now();
    const { db, updates } = makeDb({
      ...outboxQueues([
        outboxRow({ id: "evt-blocked", business_id: OTHER_BIZ }),
        outboxRow({ id: "evt-ready" })
      ]),
      contacts: [{ data: null, error: null }],
      lead_submissions: [
        { data: { leadgen_id: "1993202861289031", email: null }, error: null }
      ]
    });
    getMetaConnection.mockImplementation(async (businessId: string) =>
      businessId === BIZ ? READY_CONNECTION : null
    );
    buildConversionLeadBody.mockReturnValue("{}");
    sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });
    const summary = await drainMetaCapiEvents(db as never);
    const after = Date.now();
    expect(summary).toMatchObject({ claimed: 2, sent: 1, deferred: 1, skipped: 0 });
    expect(sendConversionLeadBody).toHaveBeenCalledTimes(1);
    const deferred = updates.find((u) => u.id === "evt-blocked");
    const sent = updates.find((u) => u.id === "evt-ready");
    expect(deferred?.fields).toMatchObject({
      status: "pending",
      last_error: "no capi-ready meta connection"
    });
    expectNextAttempt(deferred!.fields, CAPI_NOT_READY_BACKOFF_MS, before, after);
    expect(sent?.fields).toMatchObject({ status: "sent", next_attempt_at: null });
  });

  describe("per-Page dataset (PR 6)", () => {
    const LEADGEN_ID = "1993202861289031";
    const PAGE_B_CONNECTION = {
      ...READY_CONNECTION,
      dataset_id: "ds-B",
      pageToken: "page-tok-B",
      page_id: "page-B"
    };

    /** One row whose lead came from Page B via the leadgen inbox. */
    function pageBQueues() {
      return {
        ...outboxQueues([outboxRow()]),
        contacts: [
          { data: { alias_e164s: ["+16025550000"], email: "jane@x.co" }, error: null }
        ],
        lead_submissions: [
          { data: { leadgen_id: LEADGEN_ID, email: "jane@x.co" }, error: null }
        ]
      };
    }

    it("sends via the Page the lead came from, not the first connection", async () => {
      const { db, updates } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      getActiveMetaConnectionByPageId.mockResolvedValue(PAGE_B_CONNECTION);
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect(getActiveMetaConnectionByPageId).toHaveBeenCalledWith("page-B", expect.anything());
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-B", "page-tok-B", "{}");
      expect(updates[0].fields.status).toBe("sent");
    });

    it("sends via the Page connection even when the first connection is not CAPI-ready", async () => {
      const { db } = makeDb(pageBQueues());
      // The claim already fired because Page B is ready; the first row
      // (Page A) is paused, so the old first-row-only drain would defer.
      getMetaConnection.mockResolvedValue({ ...READY_CONNECTION, is_active: false });
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      getActiveMetaConnectionByPageId.mockResolvedValue(PAGE_B_CONNECTION);
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1, deferred: 0 });
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-B", "page-tok-B", "{}");
    });

    it("falls back to the first connection when the Page connection is not CAPI-ready", async () => {
      const { db } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      // Page B exists but has no dataset (CAPI off): the event still goes
      // out, on the business's first connection.
      getActiveMetaConnectionByPageId.mockResolvedValue({
        ...PAGE_B_CONNECTION,
        dataset_id: null
      });
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-1", "page-tok", "{}");
    });

    it("falls back to the first connection when the Page belongs to another business", async () => {
      const { db } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      // Page B was disconnected and later connected by another business:
      // its dataset and token belong to that business, never this one.
      getActiveMetaConnectionByPageId.mockResolvedValue({
        ...PAGE_B_CONNECTION,
        business_id: OTHER_BIZ
      });
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-1", "page-tok", "{}");
    });

    it("falls back to the first connection when the lead has no leadgen id", async () => {
      const { db } = makeDb({
        ...outboxQueues([outboxRow()]),
        contacts: [{ data: { alias_e164s: null, email: "jane@x.co" }, error: null }],
        lead_submissions: [
          { data: null, error: null },
          { data: null, error: null }
        ]
      });
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect(getMetaLeadgenInboxRowByLeadgenId).not.toHaveBeenCalled();
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-1", "page-tok", "{}");
    });

    it("falls back to the first connection when the inbox has no row for the leadgen id", async () => {
      const { db } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue(null);
      buildConversionLeadBody.mockReturnValue("{}");
      sendConversionLeadBody.mockResolvedValue({ eventsReceived: 1 });

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 1 });
      expect(getActiveMetaConnectionByPageId).not.toHaveBeenCalled();
      expect(sendConversionLeadBody).toHaveBeenCalledWith("ds-1", "page-tok", "{}");
    });

    it("defers (read backoff, attempts untouched) when the Page lookup throws", async () => {
      const before = Date.now();
      const { db, updates } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockRejectedValue(
        new Error("inbox down")
      );
      buildConversionLeadBody.mockReturnValue("{}");

      const summary = await drainMetaCapiEvents(db as never);
      const after = Date.now();
      expect(summary).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
      expect(sendConversionLeadBody).not.toHaveBeenCalled();
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        claimed_at: null,
        last_error: expect.stringContaining("page lookup")
      });
      expect(updates[0].fields).not.toHaveProperty("attempts");
      expectNextAttempt(updates[0].fields, CAPI_READ_BACKOFF_MS, before, after);
    });

    it("defers when the Page connection lookup itself throws", async () => {
      const before = Date.now();
      const { db, updates } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      getActiveMetaConnectionByPageId.mockRejectedValue(
        new Error("connection read down")
      );
      buildConversionLeadBody.mockReturnValue("{}");

      const summary = await drainMetaCapiEvents(db as never);
      const after = Date.now();
      expect(summary).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
      expect(sendConversionLeadBody).not.toHaveBeenCalled();
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        claimed_at: null,
        last_error: expect.stringContaining("page lookup")
      });
      expect(updates[0].fields).not.toHaveProperty("attempts");
      expectNextAttempt(updates[0].fields, CAPI_READ_BACKOFF_MS, before, after);
    });

    it("stringifies a non-Error Page lookup failure instead of dropping it", async () => {
      const { db, updates } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockRejectedValue("inbox string boom");
      buildConversionLeadBody.mockReturnValue("{}");

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
      expect(sendConversionLeadBody).not.toHaveBeenCalled();
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        last_error: "capi drain: page lookup: inbox string boom"
      });
    });

    it("stringifies a non-Error Page connection lookup failure", async () => {
      const { db, updates } = makeDb(pageBQueues());
      getMetaConnection.mockResolvedValue(READY_CONNECTION);
      getMetaLeadgenInboxRowByLeadgenId.mockResolvedValue({
        leadgen_id: LEADGEN_ID,
        page_id: "page-B"
      });
      getActiveMetaConnectionByPageId.mockRejectedValue("connection string boom");
      buildConversionLeadBody.mockReturnValue("{}");

      const summary = await drainMetaCapiEvents(db as never);
      expect(summary).toMatchObject({ claimed: 1, sent: 0, deferred: 1 });
      expect(sendConversionLeadBody).not.toHaveBeenCalled();
      expect(updates[0].fields).toMatchObject({
        status: "pending",
        last_error: "capi drain: page lookup: connection string boom"
      });
    });
  });

});
