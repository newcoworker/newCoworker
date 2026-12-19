import { beforeEach, describe, expect, it, vi } from "vitest";

// The residency read-routing layer is unit-tested in tests/residency-read.test.ts
// and the VPS branches of this module in tests/residency-read-flip.test.ts.
// Pin CENTRAL mode here so these tests exercise the Supabase path unchanged.
vi.mock("@/lib/residency/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/residency/read")>();
  return { ...actual, isVpsReadMode: vi.fn(async () => false) };
});

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...a: unknown[]) => defaultClientSpy(...a)
}));

vi.mock("@/lib/residency/row-delete", () => ({
  softDeleteContentRows: vi.fn()
}));

import {
  EMAIL_LOG_DEFAULT_LIMIT,
  EMAIL_LOG_MAX_LIMIT,
  getEmailBody,
  getEmailLogRow,
  listPriorEmailLogForThreadAndSender,
  threadsAnsweredByFlow,
  listEmailLogPage,
  listEmailLogForAddress,
  recordInboundTriggerEmail,
  recordNotificationEmail,
  recordBillingOwnerEmail,
  recordOutboundAssistantEmail,
  linkTenantMailboxInboundRun,
  recordTenantMailboxInbound,
  softDeleteEmailLogEntry
} from "@/lib/db/email-log";
import { softDeleteContentRows } from "@/lib/residency/row-delete";

/** listEmailLogPage chains select → eq → is(deleted_at) → order → order → limit. */
function listChain(result: { data: unknown; error: { message: string } | null }) {
  const limit = vi.fn().mockResolvedValue(result);
  const order = vi.fn();
  const ordered = { order, limit };
  order.mockReturnValue(ordered);
  const is = vi.fn(() => ordered);
  const eq = vi.fn(() => ({ is }));
  const select = vi.fn(() => ({ eq }));
  return { select, eq, is, order, limit };
}

/** listEmailLogForAddress chains select → eq → is(deleted_at) → or → order → limit. */
function addressChain(result: { data: unknown; error: { message: string } | null }) {
  const limit = vi.fn().mockResolvedValue(result);
  const order = vi.fn(() => ({ limit }));
  const or = vi.fn(() => ({ order }));
  const is = vi.fn(() => ({ or }));
  const eq = vi.fn(() => ({ is }));
  const select = vi.fn(() => ({ eq }));
  return { select, eq, is, or, order, limit };
}

function makeDb<T>(c: T) {
  return { from: vi.fn(() => c) };
}

const ROW = {
  id: "e1",
  business_id: "biz",
  direction: "outbound",
  to_email: "lead@example.com",
  from_email: "New Coworker <contact@newcoworker.com>",
  subject: "Re: Your inquiry",
  body_preview: "Hi there",
  source: "ai_flow",
  run_id: "run-1",
  flow_id: "flow-1",
  provider_message_id: "rs-1",
  created_at: "2026-06-12T10:00:00Z"
};

/** getEmailBody chains select → eq(biz) → eq(id) → is(deleted_at) → maybeSingle. */
function singleChain(result: { data: unknown; error: { message: string } | null }) {
  const maybeSingle = vi.fn().mockResolvedValue(result);
  const is = vi.fn(() => ({ maybeSingle }));
  const eqId = vi.fn(() => ({ is }));
  const eqBiz = vi.fn(() => ({ eq: eqId }));
  const select = vi.fn(() => ({ eq: eqBiz }));
  return { select, eqBiz, eqId, is, maybeSingle };
}

beforeEach(() => {
  defaultClientSpy.mockReset();
});

describe("email_log importance normalization", () => {
  it("keeps a stored score and nulls anything that is not a number", async () => {
    // The true branch matters: without it a scored row would read back unscored
    // and the Emails page sort would silently do nothing.
    const c = listChain({ data: [{ ...ROW, importance: 7 }], error: null });
    const scored = await listEmailLogPage("biz", {}, makeDb(c) as never);
    expect(scored.rows[0]?.importance).toBe(7);

    const c2 = listChain({ data: [{ ...ROW, importance: "7" }], error: null });
    const unscored = await listEmailLogPage("biz", {}, makeDb(c2) as never);
    expect(unscored.rows[0]?.importance).toBeNull();
  });
});

describe("listEmailLogPage", () => {
  it("excludes alert mail with NOT IN rather than an allowlist", async () => {
    // An allowlist of "every other source" would silently drop any source
    // added later from the Emails page; excluding is the direction that fails
    // safe. `source` is NOT NULL, so PostgREST's NOT-IN dropping NULLs (which
    // the box mirrors) cannot lose rows here.
    const limit = vi.fn().mockResolvedValue({ data: [], error: null });
    const order = vi.fn();
    order.mockReturnValue({ order, limit });
    const not = vi.fn(() => ({ order }));
    const is = vi.fn(() => ({ not }));
    const eq = vi.fn(() => ({ is }));
    const select = vi.fn(() => ({ eq }));
    await listEmailLogPage(
      "biz",
      { excludeSources: ["notification"] },
      makeDb({ select }) as never
    );
    expect(not).toHaveBeenCalledWith("source", "in", "(notification)");
  });

  it("returns rows newest-first with the default limit", async () => {
    const c = listChain({ data: [ROW], error: null });
    const page = await listEmailLogPage("biz", {}, makeDb(c) as never);
    expect(page.rows).toEqual([
      {
        ...ROW,
        is_read: false,
        archived_at: null,
        folder: null,
        labels: [],
        importance: null,
        // Null means UNKNOWN delivery, not delivered: every row predating the
        // receipts migration carries these as null.
        delivery_status: null,
        delivery_error_code: null,
        delivery_error_message: null,
        delivery_updated_at: null
      }
    ]);
    expect(c.eq).toHaveBeenCalledWith("business_id", "biz");
    // Soft-deleted mail must never show in the inbox.
    expect(c.is).toHaveBeenCalledWith("deleted_at", null);
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(c.order).toHaveBeenCalledWith("id", { ascending: false });
    expect(c.limit).toHaveBeenCalledWith(41);
  });

  it("clamps oversized and tiny limits", async () => {
    const c = listChain({ data: [], error: null });
    await listEmailLogPage("biz", { limit: 99999 }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(101);
    await listEmailLogPage("biz", { limit: 0 }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(2);
    await listEmailLogPage("biz", { limit: Number.NaN }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(41);
  });

  it("handles null data and surfaces query errors", async () => {
    const empty = listChain({ data: null, error: null });
    await expect(listEmailLogPage("biz", {}, makeDb(empty) as never)).resolves.toEqual({
      rows: [],
      nextCursor: null
    });
    const broken = listChain({ data: null, error: { message: "boom" } });
    await expect(listEmailLogPage("biz", {}, makeDb(broken) as never)).rejects.toThrow(
      "listEmailLogPage: boom"
    );
  });

  it("uses the default service client when none is injected", async () => {
    const c = listChain({ data: [], error: null });
    defaultClientSpy.mockResolvedValueOnce(makeDb(c));
    await expect(listEmailLogPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });
  });
});

describe("listEmailLogForAddress", () => {
  it("matches FROM or TO the address (case-insensitive) newest-first, scoped to the business", async () => {
    const c = addressChain({ data: [ROW], error: null });
    const rows = await listEmailLogForAddress("biz", "lead@example.com", {}, makeDb(c) as never);
    expect(rows).toEqual([ROW]);
    expect(c.eq).toHaveBeenCalledWith("business_id", "biz");
    expect(c.or).toHaveBeenCalledWith(
      `from_email.ilike."lead@example.com",to_email.ilike."lead@example.com"`
    );
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(c.limit).toHaveBeenCalledWith(EMAIL_LOG_DEFAULT_LIMIT);
  });

  it("escapes LIKE/PostgREST metacharacters so a local-part like joe_smith is a literal", async () => {
    const c = addressChain({ data: [], error: null });
    await listEmailLogForAddress("biz", "joe_smith@x.com", {}, makeDb(c) as never);
    // `_` → `\_` (LIKE), then the backslash is doubled for the PostgREST
    // double-quoted literal → `\\_`.
    expect(c.or).toHaveBeenCalledWith(
      `from_email.ilike."joe\\\\_smith@x.com",to_email.ilike."joe\\\\_smith@x.com"`
    );
  });

  it("trims and short-circuits to [] for an empty/whitespace address (never queries)", async () => {
    const c = addressChain({ data: [ROW], error: null });
    expect(await listEmailLogForAddress("biz", "   ", {}, makeDb(c) as never)).toEqual([]);
    expect(c.select).not.toHaveBeenCalled();
  });

  it("clamps oversized and tiny limits", async () => {
    const c = addressChain({ data: [], error: null });
    await listEmailLogForAddress("biz", "a@x.com", { limit: 99999 }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(EMAIL_LOG_MAX_LIMIT);
    await listEmailLogForAddress("biz", "a@x.com", { limit: 0 }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(1);
    await listEmailLogForAddress("biz", "a@x.com", { limit: Number.NaN }, makeDb(c) as never);
    expect(c.limit).toHaveBeenCalledWith(EMAIL_LOG_DEFAULT_LIMIT);
  });

  it("handles null data and surfaces query errors", async () => {
    const empty = addressChain({ data: null, error: null });
    await expect(
      listEmailLogForAddress("biz", "a@x.com", {}, makeDb(empty) as never)
    ).resolves.toEqual([]);
    const broken = addressChain({ data: null, error: { message: "boom" } });
    await expect(
      listEmailLogForAddress("biz", "a@x.com", {}, makeDb(broken) as never)
    ).rejects.toThrow("listEmailLogForAddress: boom");
  });

  it("uses the default service client when none is injected", async () => {
    const c = addressChain({ data: [], error: null });
    defaultClientSpy.mockResolvedValueOnce(makeDb(c));
    await expect(listEmailLogForAddress("biz", "a@x.com")).resolves.toEqual([]);
  });
});

describe("recordOutboundAssistantEmail: the row has to be findable by thread", () => {
  /**
   * Every outbound row in production carried thread_id NULL until Aug 10 2026,
   * so `threadsWeHaveRepliedOn` could never match one and the signal it feeds
   * was dead. Asserting the INSERT payload rather than a helper's return
   * value, because the column being written is the whole point.
   */
  it("writes the conversation id when the caller threaded the send", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail(
      {
        businessId: "biz",
        toEmail: "a@b.c",
        subject: "Re: hi",
        bodyText: "hello",
        source: "email_coworker",
        fromEmail: "team@newcoworker.com",
        threadId: "t-7"
      },
      db as never
    );
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-7" }));
  });

  it("writes null rather than an empty string when there is no thread", async () => {
    // An empty string would match nothing and read as a real id in the column.
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    for (const threadId of [undefined, "", "   "]) {
      await recordOutboundAssistantEmail(
        {
          businessId: "biz",
          toEmail: "a@b.c",
          subject: "hi",
          bodyText: "hello",
          source: "dashboard_chat",
          fromEmail: null,
          ...(threadId === undefined ? {} : { threadId })
        },
        db as never
      );
    }
    for (const call of insert.mock.calls) {
      expect((call[0] as { thread_id: unknown }).thread_id).toBeNull();
    }
  });
});

describe("threadsAnsweredByFlow", () => {
  /**
   * "Did a GATED flow reply here", not "did anything of ours reply here".
   * The discriminator is run_id: the flow worker stamps its run on every email
   * it logs, while the coworker and the outreach sweep both write null.
   */
  const chain = (result: { data: unknown; error: { message: string } | null }) => {
    const inFn = vi.fn().mockResolvedValue(result);
    const notFn = vi.fn(() => ({ in: inFn }));
    const eqDir = vi.fn(() => ({ not: notFn }));
    const eqBiz = vi.fn(() => ({ eq: eqDir }));
    const select = vi.fn(() => ({ eq: eqBiz }));
    return { db: { from: vi.fn(() => ({ select })) }, select, eqBiz, eqDir, notFn, inFn };
  };

  it("matches only outbound rows that carry a run id", async () => {
    const c = chain({ data: [{ thread_id: "t1" }], error: null });
    expect([...(await threadsAnsweredByFlow("biz", ["t1", "t2"], c.db as never))]).toEqual(["t1"]);
    expect(c.eqDir).toHaveBeenCalledWith("direction", "outbound");
    // The whole distinction: a coworker or outreach send writes run_id null,
    // and blocking on those would stop the coworker after its own first reply.
    expect(c.notFn).toHaveBeenCalledWith("run_id", "is", null);
  });

  it("dedupes and drops blanks, and skips the query when there is nothing to ask", async () => {
    const c = chain({ data: [], error: null });
    await threadsAnsweredByFlow("biz", ["t1", "t1", "  ", "t2"], c.db as never);
    expect(c.inFn).toHaveBeenCalledWith("thread_id", ["t1", "t2"]);

    const c2 = chain({ data: [], error: null });
    expect(await threadsAnsweredByFlow("biz", ["", " "], c2.db as never)).toEqual(new Set());
    expect(c2.select).not.toHaveBeenCalled();
  });

  it("fails OPEN, on a query error and on a non-Error throw alike", async () => {
    // A read failure costs one duplicate reply; failing closed would silence
    // the coworker on every thread it owns.
    const c = chain({ data: null, error: { message: "boom" } });
    expect(await threadsAnsweredByFlow("biz", ["t1"], c.db as never)).toEqual(new Set());
    const throwing = {
      from: () => {
        throw "connection reset";
      }
    };
    expect(await threadsAnsweredByFlow("biz", ["t1"], throwing as never)).toEqual(new Set());
  });

  it("treats a null payload as no flow-answered threads", async () => {
    // PostgREST can answer with neither rows nor an error.
    const c = chain({ data: null, error: null });
    expect(await threadsAnsweredByFlow("biz", ["t1"], c.db as never)).toEqual(new Set());
  });

  it("ignores null thread ids and falls back to the default client", async () => {
    const c = chain({ data: [{ thread_id: null }, { thread_id: "t9" }], error: null });
    expect([...(await threadsAnsweredByFlow("biz", ["t9"], c.db as never))]).toEqual(["t9"]);
    const c2 = chain({ data: [{ thread_id: "t8" }], error: null });
    defaultClientSpy.mockResolvedValue(c2.db);
    expect([...(await threadsAnsweredByFlow("biz", ["t8"]))]).toEqual(["t8"]);
  });
});

describe("getEmailLogRow", () => {
  /**
   * The deep link in the HQ alert names one row by id. The Emails page renders
   * only the newest 100, and the reading pane resolves its selection against
   * that array, so without this fetcher a link tapped days later opens the
   * page to nothing.
   */
  it("returns the normalized row for an id inside the business", async () => {
    const c = singleChain({ data: ROW, error: null });
    expect(await getEmailLogRow("biz", "e1", makeDb(c) as never)).toEqual({
      ...ROW,
      is_read: false,
      archived_at: null,
      folder: null,
      labels: [],
      importance: null,
      delivery_status: null,
      delivery_error_code: null,
      delivery_error_message: null,
      delivery_updated_at: null
    });
    // Scoped by business AND excluding soft-deleted rows: a guessed uuid must
    // never read another tenant's mail.
    expect(c.eqBiz).toHaveBeenCalledWith("business_id", "biz");
    expect(c.eqId).toHaveBeenCalledWith("id", "e1");
    expect(c.is).toHaveBeenCalledWith("deleted_at", null);
  });

  it("returns null for an id that is missing or belongs to someone else", async () => {
    const c = singleChain({ data: null, error: null });
    expect(await getEmailLogRow("biz", "nope", makeDb(c) as never)).toBeNull();
  });

  it("returns null for a blank id without touching the database", async () => {
    const c = singleChain({ data: ROW, error: null });
    expect(await getEmailLogRow("biz", "   ", makeDb(c) as never)).toBeNull();
    expect(c.select).not.toHaveBeenCalled();
  });

  it("throws on a query error rather than pretending the row is gone", async () => {
    const c = singleChain({ data: null, error: { message: "boom" } });
    await expect(getEmailLogRow("biz", "e1", makeDb(c) as never)).rejects.toThrow(
      "getEmailLogRow: boom"
    );
  });

  it("falls back to the default service client when none is passed", async () => {
    const c = singleChain({ data: ROW, error: null });
    defaultClientSpy.mockResolvedValue(makeDb(c));
    expect((await getEmailLogRow("biz", "e1"))?.id).toBe(ROW.id);
  });
});

describe("getEmailBody", () => {
  it("returns the body + attachments scoped by business + id", async () => {
    const att = {
      filename: "quote.pdf",
      mime_type: "application/pdf",
      size_bytes: 1234,
      storage_path: "inbound/abc/0-quote.pdf"
    };
    const c = singleChain({
      data: { body_preview: "hi", body_full: "hi there", body_html: "<b>hi</b>", attachments: [att] },
      error: null
    });
    const body = await getEmailBody("biz", "e1", makeDb(c as never) as never);
    expect(body).toEqual({
      body_preview: "hi",
      body_full: "hi there",
      body_html: "<b>hi</b>",
      attachments: [att]
    });
    expect(c.select).toHaveBeenCalledWith("body_preview, body_full, body_html, attachments");
    expect(c.eqBiz).toHaveBeenCalledWith("business_id", "biz");
    expect(c.eqId).toHaveBeenCalledWith("id", "e1");
    expect(c.is).toHaveBeenCalledWith("deleted_at", null);
  });

  it("returns null when the id is not found for the business", async () => {
    const c = singleChain({ data: null, error: null });
    expect(await getEmailBody("biz", "missing", makeDb(c as never) as never)).toBeNull();
  });

  it("throws on a query error", async () => {
    const c = singleChain({ data: null, error: { message: "boom" } });
    await expect(getEmailBody("biz", "e1", makeDb(c as never) as never)).rejects.toThrow(
      "getEmailBody: boom"
    );
  });

  it("defaults attachments to [] and uses the default client when none is injected", async () => {
    const c = singleChain({ data: { body_preview: "p", body_full: null }, error: null });
    defaultClientSpy.mockResolvedValueOnce(makeDb(c as never));
    expect(await getEmailBody("biz", "e1")).toEqual({
      body_preview: "p",
      body_full: null,
      body_html: null,
      attachments: []
    });
  });
});

describe("recordInboundTriggerEmail", () => {
  const input = {
    businessId: "biz",
    fromEmail: "leads@rx.com",
    subject: "New referral",
    bodyText: "x".repeat(600),
    flowId: "flow-1",
    runId: "run-1",
    providerMessageId: "m1"
  };

  /** insert().select().single(), the id is returned for the trigger scope. */
  const insertReturning = (result: { data?: unknown; error?: { message: string } | null }) =>
    vi.fn(() => ({ select: () => ({ single: () => Promise.resolve(result) }) }));

  it("inserts an inbound row with a capped body preview, and answers its id", async () => {
    const insert = insertReturning({ data: { id: "elog-9" }, error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    // The id is the whole point: {{trigger.email_log_id}} is what a reply
    // resolves its thread from, and returning void left it empty in the scope.
    expect(await recordInboundTriggerEmail(input, db as never)).toBe("elog-9");
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz",
        direction: "inbound",
        source: "email_trigger",
        from_email: "leads@rx.com",
        subject: "New referral",
        body_preview: "x".repeat(500),
        run_id: "run-1",
        flow_id: "flow-1",
        provider_message_id: "m1"
      })
    );
  });

  it("stores the html body and attachment metadata when captured", async () => {
    const insert = insertReturning({ data: { id: "elog-10" }, error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordInboundTriggerEmail(
      {
        ...input,
        bodyHtml: "<p>Amount paid: $42.00</p>",
        attachments: [
          {
            filename: "Invoice-1001.pdf",
            mime_type: "application/octet-stream",
            size_bytes: 1234,
            storage_path: null
          }
        ]
      },
      db as never
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        body_html: "<p>Amount paid: $42.00</p>",
        attachments: [
          {
            filename: "Invoice-1001.pdf",
            mime_type: "application/octet-stream",
            size_bytes: 1234,
            storage_path: null
          }
        ]
      })
    );
  });

  it("only logs on insert error (best-effort)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = insertReturning({ data: null, error: { message: "down" } });
    const db = { from: vi.fn(() => ({ insert })) };
    // Null, not a throw: a logging failure costs the reply its threading,
    // never the run.
    await expect(recordInboundTriggerEmail(input, db as never)).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalledWith("recordInboundTriggerEmail", "down");
    errSpy.mockRestore();
  });

  it("answers null when the insert reports success but returns no row", async () => {
    // A driver that resolves { data: null, error: null } must not produce an
    // undefined id, which would render as the string "undefined" in
    // {{trigger.email_log_id}} and resolve to no thread at all.
    const insert = insertReturning({ data: null, error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    expect(await recordInboundTriggerEmail(input, db as never)).toBeNull();
  });

  it("uses the default service client when none is injected", async () => {
    const insert = insertReturning({ data: { id: "elog-1" }, error: null });
    defaultClientSpy.mockResolvedValueOnce({ from: vi.fn(() => ({ insert })) });
    await recordInboundTriggerEmail(input);
    expect(insert).toHaveBeenCalled();
  });
});

describe("recordTenantMailboxInbound", () => {
  const input = {
    businessId: "biz",
    toEmail: "amy@newcoworker.com",
    fromEmail: "jane@example.com",
    subject: "Quote please",
    bodyText: "z".repeat(600),
    flowId: "flow-1",
    runId: "run-1",
    providerMessageId: "<m1@x>"
  };

  /** insert().select("id").maybeSingle() chain returning the given result. */
  const insertingDb = (result: { data: unknown; error: { message: string } | null }) => {
    const maybeSingle = vi.fn().mockResolvedValue(result);
    const select = vi.fn(() => ({ maybeSingle }));
    const insert = vi.fn(() => ({ select }));
    return { insert, db: { from: vi.fn(() => ({ insert })) } };
  };

  it("inserts an inbound tenant-mailbox row with a capped preview", async () => {
    const { insert, db } = insertingDb({ data: { id: "log-1" }, error: null });
    const id = await recordTenantMailboxInbound({ ...input, bodyHtml: "<p>z</p>" }, db as never);
    expect(id).toBe("log-1");
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz",
        direction: "inbound",
        source: "tenant_mailbox_inbound",
        to_email: "amy@newcoworker.com",
        from_email: "jane@example.com",
        subject: "Quote please",
        body_preview: "z".repeat(500),
        body_full: "z".repeat(600),
        body_html: "<p>z</p>",
        run_id: "run-1",
        flow_id: "flow-1",
        provider_message_id: "<m1@x>"
      })
    );
  });

  it("defaults optional fields to null and a missing returned id to null", async () => {
    const { insert, db } = insertingDb({ data: null, error: null });
    const id = await recordTenantMailboxInbound(
      { businessId: "biz", toEmail: "a@nc.com", fromEmail: "b@x.com", subject: "s", bodyText: "t" },
      db as never
    );
    expect(id).toBeNull();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        run_id: null,
        flow_id: null,
        provider_message_id: null,
        body_html: null
      })
    );
  });

  it("only logs on insert error (best-effort), returning null", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = insertingDb({ data: null, error: { message: "down" } });
    await expect(recordTenantMailboxInbound(input, db as never)).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalledWith("recordTenantMailboxInbound", "down");
    errSpy.mockRestore();
  });

  it("uses the default service client when none is injected", async () => {
    const { insert, db } = insertingDb({ data: { id: "log-2" }, error: null });
    defaultClientSpy.mockResolvedValueOnce(db);
    expect(await recordTenantMailboxInbound(input)).toBe("log-2");
    expect(insert).toHaveBeenCalled();
  });

  it("never throws when the client cannot be created", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    defaultClientSpy.mockRejectedValueOnce(new Error("no env"));
    await expect(recordTenantMailboxInbound(input)).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalledWith("recordTenantMailboxInbound", "no env");
    defaultClientSpy.mockRejectedValueOnce("weird");
    await expect(recordTenantMailboxInbound(input)).resolves.toBeNull();
    expect(errSpy).toHaveBeenCalledWith("recordTenantMailboxInbound", "weird");
    errSpy.mockRestore();
  });
});

describe("linkTenantMailboxInboundRun", () => {
  const linkage = { flowId: "flow-1", runId: "run-1" };

  /** update().eq().eq() chain resolving to the given result. */
  const updatingDb = (result: { error: { message: string } | null }) => {
    const eq2 = vi.fn().mockResolvedValue(result);
    const eq1 = vi.fn(() => ({ eq: eq2 }));
    const update = vi.fn(() => ({ eq: eq1 }));
    return { update, eq1, eq2, db: { from: vi.fn(() => ({ update })) } };
  };

  it("stamps the flow/run linkage scoped to the business + row", async () => {
    const { update, eq1, eq2, db } = updatingDb({ error: null });
    await linkTenantMailboxInboundRun("biz", "log-1", linkage, db as never);
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(update).toHaveBeenCalledWith({ flow_id: "flow-1", run_id: "run-1" });
    expect(eq1).toHaveBeenCalledWith("business_id", "biz");
    expect(eq2).toHaveBeenCalledWith("id", "log-1");
  });

  it("only logs on update error and never throws (best-effort)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = updatingDb({ error: { message: "down" } });
    await expect(
      linkTenantMailboxInboundRun("biz", "log-1", linkage, db as never)
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("linkTenantMailboxInboundRun", "down");

    defaultClientSpy.mockRejectedValueOnce(new Error("no env"));
    await expect(linkTenantMailboxInboundRun("biz", "log-1", linkage)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("linkTenantMailboxInboundRun", "no env");
    defaultClientSpy.mockRejectedValueOnce("weird");
    await expect(linkTenantMailboxInboundRun("biz", "log-1", linkage)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("linkTenantMailboxInboundRun", "weird");
    errSpy.mockRestore();
  });

  it("uses the default service client when none is injected", async () => {
    const { update, db } = updatingDb({ error: null });
    defaultClientSpy.mockResolvedValueOnce(db);
    await linkTenantMailboxInboundRun("biz", "log-1", linkage);
    expect(update).toHaveBeenCalled();
  });
});

describe("recordNotificationEmail", () => {
  const input = {
    businessId: "biz",
    toEmail: "owner@biz.com",
    subject: "Urgent: new lead",
    bodyText: "z".repeat(600),
    providerMessageId: "re_1",
    fromEmail: "New Coworker <contact@newcoworker.com>"
  };

  it("gives an alert email a row so its delivery receipt has somewhere to land", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordNotificationEmail(input, db as never);
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz",
        direction: "outbound",
        source: "notification",
        to_email: "owner@biz.com",
        from_email: "New Coworker <contact@newcoworker.com>",
        subject: "Urgent: new lead",
        body_preview: "z".repeat(500),
        provider_message_id: "re_1",
        // Nobody triages the platform's own mail.
        is_read: true,
        // What "sent" has always meant: the send call returned. A receipt
        // upgrades it to delivered, or replaces it with the bounce.
        delivery_status: "sent"
      })
    );
  });

  it("leaves delivery UNKNOWN when the provider returned no id", async () => {
    // Without an id no receipt can ever find this row, so claiming `sent`
    // would assert something we will never be able to correct.
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordNotificationEmail({ ...input, providerMessageId: null }, db as never);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ provider_message_id: null, delivery_status: null })
    );
  });

  it("only logs on failure, so a logging error never fails a sent alert", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = vi.fn().mockResolvedValue({ error: { message: "down" } });
    await recordNotificationEmail(input, { from: vi.fn(() => ({ insert })) } as never);
    expect(errSpy).toHaveBeenCalledWith("recordNotificationEmail", "down");

    const thrower = { from: vi.fn(() => { throw new Error("boom"); }) };
    await recordNotificationEmail(input, thrower as never);
    expect(errSpy).toHaveBeenCalledWith("recordNotificationEmail", "boom");

    const nonError = { from: vi.fn(() => { throw "nope"; }) };
    await recordNotificationEmail(input, nonError as never);
    expect(errSpy).toHaveBeenCalledWith("recordNotificationEmail", "nope");
    errSpy.mockRestore();
  });

  it("falls back to the service client when none is injected", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    defaultClientSpy.mockResolvedValue({ from: vi.fn(() => ({ insert })) });
    await recordNotificationEmail(input);
    expect(insert).toHaveBeenCalled();
  });
});

describe("recordBillingOwnerEmail", () => {
  const input = {
    businessId: "6cc2d7ba-a007-49d4-93a4-586967e147f1",
    toEmail: "selena@example.com",
    template: "payment-declined",
    subject: "Your subscription payment was declined",
    bodyText: "z".repeat(600),
    providerMessageId: "re_1",
    status: "sent" as const
  };

  beforeEach(() => {
    delete process.env.MAILER_EMAIL;
  });

  it("logs a sent billing email under source notification with billing labels", async () => {
    process.env.MAILER_EMAIL = "  billing@example.com  ";
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordBillingOwnerEmail(input, db as never);
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "6cc2d7ba-a007-49d4-93a4-586967e147f1",
        to_email: "selena@example.com",
        from_email: "billing@example.com",
        source: "notification",
        labels: ["billing", "payment-declined"],
        provider_message_id: "re_1",
        delivery_status: "sent",
        is_read: true,
        body_preview: "z".repeat(500)
      })
    );
    expect(insert.mock.calls[0][0]).not.toHaveProperty("delivery_error_code");
  });

  it("leaves delivery unknown when the send returned no id", async () => {
    process.env.MAILER_EMAIL = "";
    const insert = vi.fn().mockResolvedValue({ error: null });
    await recordBillingOwnerEmail(
      { ...input, providerMessageId: null },
      { from: vi.fn(() => ({ insert })) } as never
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        from_email: null,
        provider_message_id: null,
        delivery_status: null
      })
    );
  });

  it("records a failed send with the error", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    await recordBillingOwnerEmail(
      { ...input, providerMessageId: null, status: "failed", errorMessage: "smtp down" },
      { from: vi.fn(() => ({ insert })) } as never
    );
    const row = insert.mock.calls[0][0];
    expect(row.delivery_status).toBe("failed");
    expect(row.delivery_error_code).toBe("send_failed");
    expect(row.delivery_error_message).toBe("smtp down");
    expect(row.from_email).toBeNull();
    expect(typeof row.delivery_updated_at).toBe("string");
  });

  it("only logs on failure, so a logging error never fails the billing mail", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = vi.fn().mockResolvedValue({ error: { message: "down" } });
    await recordBillingOwnerEmail(input, { from: vi.fn(() => ({ insert })) } as never);
    expect(errSpy).toHaveBeenCalledWith("recordBillingOwnerEmail", "down");

    const thrower = { from: vi.fn(() => { throw new Error("boom"); }) };
    await recordBillingOwnerEmail(input, thrower as never);
    expect(errSpy).toHaveBeenCalledWith("recordBillingOwnerEmail", "boom");

    const nonError = { from: vi.fn(() => { throw "nope"; }) };
    await recordBillingOwnerEmail(input, nonError as never);
    expect(errSpy).toHaveBeenCalledWith("recordBillingOwnerEmail", "nope");
    errSpy.mockRestore();
  });

  it("falls back to the service client when none is injected", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    defaultClientSpy.mockResolvedValue({ from: vi.fn(() => ({ insert })) });
    await recordBillingOwnerEmail({ ...input, errorMessage: null, status: "failed", providerMessageId: null });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ delivery_status: "failed", delivery_error_message: null })
    );
  });
});

describe("recordOutboundAssistantEmail", () => {
  const input = {
    businessId: "biz",
    toEmail: "lead@example.com",
    subject: "Following up",
    bodyText: "y".repeat(600),
    source: "dashboard_chat" as const,
    fromEmail: "owner@biz.com",
    providerMessageId: "gm-1"
  };

  it("inserts an outbound row with a capped body preview and the surface source", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail(input, db as never);
    expect(db.from).toHaveBeenCalledWith("email_log");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz",
        direction: "outbound",
        source: "dashboard_chat",
        to_email: "lead@example.com",
        // The sending mailbox address, threaded in from the send result so
        // the Emails pane can show WHO sent it instead of a dash.
        from_email: "owner@biz.com",
        subject: "Following up",
        body_preview: "y".repeat(500),
        run_id: null,
        flow_id: null,
        provider_message_id: "gm-1"
      })
    );
  });

  it("stores a null from_email when the connection metadata had no address", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail({ ...input, fromEmail: null }, db as never);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ from_email: null }));
  });

  it("stores cc as CSV and treats an empty bcc array as null", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail(
      { ...input, ccEmails: ["a@x.com", "b@x.com"], bccEmails: [] },
      db as never
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ cc_email: "a@x.com, b@x.com", bcc_email: null })
    );
  });

  it("defaults missing cc/bcc to null", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail(input, db as never);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ cc_email: null, bcc_email: null })
    );
  });

  it("defaults a missing providerMessageId to null", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const db = { from: vi.fn(() => ({ insert })) };
    await recordOutboundAssistantEmail(
      { ...input, source: "sms_assistant", providerMessageId: undefined },
      db as never
    );
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sms_assistant", provider_message_id: null })
    );
  });

  it("only logs on insert error (best-effort)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insert = vi.fn().mockResolvedValue({ error: { message: "down" } });
    const db = { from: vi.fn(() => ({ insert })) };
    await expect(recordOutboundAssistantEmail(input, db as never)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("recordOutboundAssistantEmail", "down");
    errSpy.mockRestore();
  });

  it("uses the default service client when none is injected", async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    defaultClientSpy.mockResolvedValueOnce({ from: vi.fn(() => ({ insert })) });
    await recordOutboundAssistantEmail(input);
    expect(insert).toHaveBeenCalled();
  });

  it("never throws, even when the client cannot be created", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    defaultClientSpy.mockRejectedValueOnce(new Error("no env"));
    await expect(recordOutboundAssistantEmail(input)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("recordOutboundAssistantEmail", "no env");
    defaultClientSpy.mockRejectedValueOnce("weird");
    await expect(recordOutboundAssistantEmail(input)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith("recordOutboundAssistantEmail", "weird");
    errSpy.mockRestore();
  });
});

describe("softDeleteEmailLogEntry", () => {
  it("delegates to the residency-aware soft delete with an id filter", async () => {
    vi.mocked(softDeleteContentRows).mockResolvedValue({ central: 1, box: null });
    const db = { from: vi.fn() };
    expect(await softDeleteEmailLogEntry("biz", "e1", "user-1", db as never)).toBe(1);
    expect(softDeleteContentRows).toHaveBeenCalledWith(
      "biz",
      "email_log",
      [{ column: "id", op: "eq", value: "e1" }],
      "user-1",
      { client: db }
    );
  });

  it("counts box-only stamps (vps-mode purged central) and defaults deps", async () => {
    vi.mocked(softDeleteContentRows).mockResolvedValue({ central: 0, box: 2 });
    expect(await softDeleteEmailLogEntry("biz", "e1", null)).toBe(2);
    expect(softDeleteContentRows).toHaveBeenCalledWith(
      "biz",
      "email_log",
      [{ column: "id", op: "eq", value: "e1" }],
      null,
      {}
    );
  });
});


describe("listPriorEmailLogForThreadAndSender", () => {
  /**
   * select → eq(biz) → in/or → order → limit, one chain serving every query
   * leg. Legs are built thread-first, then sender inbound chunks, then
   * sender outbound chunks, and each limit() call consumes the next queued
   * result (the last result repeats). The thread axis uses `.in()`; the
   * sender axes use `.or()` with escaped exact ilikes per sender (see
   * listPriorEmailLogForThreadAndSender).
   */
  function historyChain(results: Array<{ data: unknown; error: { message: string } | null }>) {
    let i = 0;
    const limit = vi.fn(() => Promise.resolve(results[Math.min(i, results.length - 1)]));
    limit.mockImplementation(() => Promise.resolve(results[Math.min(i++, results.length - 1)]));
    const order = vi.fn(() => ({ limit }));
    const inFn = vi.fn(() => ({ order }));
    const orFn = vi.fn(() => ({ order }));
    const eq = vi.fn(() => ({ in: inFn, or: orFn }));
    const select = vi.fn(() => ({ eq }));
    return { select, eq, inFn, orFn, order, limit };
  }

  const threadRow = (id: string, created_at: string) => ({
    id,
    thread_id: "t1",
    direction: "inbound",
    from_email: "luis@agency.example.com",
    subject: "Re: [Contact form] Quick idea",
    body_preview: "Following up.",
    provider_message_id: `m-${id}`,
    created_at
  });

  it("merges both axes, dedupes by id, newest first", async () => {
    const c = historyChain([
      { data: [threadRow("r1", "2026-11-19T10:00:00Z"), threadRow("r2", "2026-11-18T10:00:00Z")], error: null },
      {
        data: [
          threadRow("r2", "2026-11-18T10:00:00Z"),
          { ...threadRow("r3", "2026-11-19T12:00:00Z"), thread_id: "t-other" }
        ],
        error: null
      }
    ]);
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      ["t1", "t1", " "],
      ["luis@agency.example.com"],
      makeDb(c) as never
    );
    expect(rows.map((r) => r.id)).toEqual(["r3", "r1", "r2"]);
    expect(c.eq).toHaveBeenCalledWith("business_id", "biz");
    expect(c.inFn).toHaveBeenCalledWith("thread_id", ["t1"]);
    const orArgs = (c.orFn.mock.calls as unknown as string[][]).map((call) => call[0]);
    // Inbound leg: from_email only. Outbound leg: recipient arms on all
    // three columns, direction-scoped so inbound cc's cannot consume it.
    expect(orArgs[0]).toContain('from_email.ilike."luis@agency.example.com"');
    expect(orArgs[1]).toContain("and(direction.eq.outbound,or(");
    expect(orArgs[1]).toContain('to_email.ilike."luis@agency.example.com"');
    expect(orArgs[1]).toContain('cc_email.ilike."%, luis@agency.example.com"');
    expect(orArgs[1]).toContain('bcc_email.ilike."%<luis@agency.example.com>"');
    expect(c.select).toHaveBeenCalledWith(
      expect.stringContaining("to_email, cc_email, bcc_email")
    );
  });

  it("queries only the axis that has values", async () => {
    const c = historyChain([{ data: [], error: null }]);
    await listPriorEmailLogForThreadAndSender("biz", [], ["a@x.com"], makeDb(c) as never);
    // Sender axis only: one inbound leg plus one outbound leg.
    expect(c.select).toHaveBeenCalledTimes(2);
    expect((c.orFn.mock.calls as unknown as string[][])[0][0]).toContain('from_email.ilike."a@x.com"');
    expect(c.inFn).not.toHaveBeenCalled();

    const c2 = historyChain([{ data: [], error: null }]);
    await listPriorEmailLogForThreadAndSender("biz", ["t1"], [], makeDb(c2) as never);
    expect(c2.select).toHaveBeenCalledTimes(1);
    expect(c2.inFn).toHaveBeenCalledWith("thread_id", ["t1"]);
    expect(c2.orFn).not.toHaveBeenCalled();
  });

  it("builds its own client when none is passed", async () => {
    const c = historyChain([{ data: [], error: null }]);
    defaultClientSpy.mockResolvedValueOnce(makeDb(c));
    expect(await listPriorEmailLogForThreadAndSender("biz", ["t1"], [])).toEqual([]);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
    expect(c.select).toHaveBeenCalledTimes(1);
  });

  it("sorts a row with no created_at without crashing", async () => {
    // A null date sorts as the empty string, so it lands last; the point
    // is the sort itself must not throw on the missing value.
    const c = historyChain([
      {
        data: [
          threadRow("r1", "2026-11-19T10:00:00Z"),
          threadRow("r2", "2026-11-18T10:00:00Z"),
          { ...threadRow("r0", "2026-11-17T10:00:00Z"), created_at: null }
        ],
        error: null
      }
    ]);
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      ["t1"],
      [],
      makeDb(c) as never
    );
    expect(rows.map((r) => r.id)).toEqual(["r1", "r2", "r0"]);

    // Same rows, null first: the sort must also compare a null date on the
    // left-hand side, not only as the value being inserted.
    const c2 = historyChain([
      {
        data: [
          { ...threadRow("r0", "2026-11-17T10:00:00Z"), created_at: null },
          threadRow("r1", "2026-11-19T10:00:00Z"),
          threadRow("r2", "2026-11-18T10:00:00Z")
        ],
        error: null
      }
    ]);
    const rows2 = await listPriorEmailLogForThreadAndSender(
      "biz",
      ["t1"],
      [],
      makeDb(c2) as never
    );
    expect(rows2.map((r) => r.id)).toEqual(["r1", "r2", "r0"]);
  });

  it("degrades to no rows when building its own client fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    defaultClientSpy.mockRejectedValueOnce(new Error("no service key"));
    expect(await listPriorEmailLogForThreadAndSender("biz", ["t1"], [])).toEqual([]);
    defaultClientSpy.mockRejectedValueOnce("connection reset");
    expect(await listPriorEmailLogForThreadAndSender("biz", ["t1"], [])).toEqual([]);
    err.mockRestore();
  });

  it("caps merged rows but keeps outbound evidence past the cap, bounded", async () => {
    // 60 newer inbound rows fill the merged cap; outbound rows past it
    // (to/cc/bcc) are kept up to one more cap's worth, then the scan stops.
    const inbound = Array.from({ length: 60 }, (_, i) => ({
      ...threadRow(`in-${i}`, `2026-11-19T10:${String(i).padStart(2, "0")}:00Z`),
      to_email: "team@example.com",
      cc_email: null,
      bcc_email: null
    }));
    const outbound = Array.from({ length: 60 }, (_, i) => ({
      ...threadRow(`out-${i}`, `2026-11-01T10:${String(i).padStart(2, "0")}:00Z`),
      direction: "outbound",
      from_email: "team@example.com",
      to_email: i % 3 === 0 ? "luis@agency.example.com" : "other@example.com",
      cc_email: i % 3 === 1 ? "luis@agency.example.com" : null,
      bcc_email: i % 3 === 2 ? "luis@agency.example.com" : null
    }));
    const c = historyChain([
      { data: inbound, error: null },
      { data: outbound, error: null }
    ]);
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["luis@agency.example.com"],
      makeDb(c) as never
    );
    expect(rows).toHaveLength(100);
    expect(rows.filter((r) => r.direction === "outbound")).toHaveLength(50);
    // Newest first throughout, appended outbound evidence included.
    const dates = rows.map((r) => String(r.created_at));
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("does not query at all when both inputs are empty", async () => {
    const c = historyChain([{ data: [], error: null }]);
    expect(await listPriorEmailLogForThreadAndSender("biz", [" ", ""], [], makeDb(c) as never)).toEqual(
      []
    );
    expect(c.select).not.toHaveBeenCalled();
  });

  it("degrades to no rows on a read error, never a thrown poll", async () => {
    const c = historyChain([
      { data: null, error: { message: "boom" } },
      { data: [], error: null }
    ]);
    expect(
      await listPriorEmailLogForThreadAndSender("biz", ["t1"], ["a@x.com"], makeDb(c) as never)
    ).toEqual([]);
  });

  it("degrades to no rows when the sender-axis read errors", async () => {
    const c = historyChain([
      { data: [], error: null },
      { data: null, error: { message: "sender boom" } }
    ]);
    expect(
      await listPriorEmailLogForThreadAndSender("biz", ["t1"], ["a@x.com"], makeDb(c) as never)
    ).toEqual([]);
  });

  it("keeps thread-axis rows when the sender axis errors, and vice versa", async () => {
    // Error isolation per axis: a sender-axis failure (e.g. an oversized
    // filter PostgREST rejects) must never discard thread-axis results.
    const c = historyChain([
      { data: [threadRow("r1", "2026-11-19T10:00:00Z")], error: null },
      { data: null, error: { message: "sender boom" } }
    ]);
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      ["t1"],
      ["luis@agency.example.com"],
      makeDb(c) as never
    );
    expect(rows.map((r) => r.id)).toEqual(["r1"]);

    const c2 = historyChain([
      { data: null, error: { message: "thread boom" } },
      {
        data: [{ ...threadRow("r3", "2026-11-19T12:00:00Z"), thread_id: "t-other" }],
        error: null
      }
    ]);
    const rows2 = await listPriorEmailLogForThreadAndSender(
      "biz",
      ["t1"],
      ["luis@agency.example.com"],
      makeDb(c2) as never
    );
    expect(rows2.map((r) => r.id)).toEqual(["r3"]);
  });

  it("chunks the sender axis so no single filter grows unbounded", async () => {
    // A poll can carry up to 100 distinct senders; one .or() with every
    // sender's predicates can exceed PostgREST/URL limits. Each query's
    // filter must stay small, and every sender must still be covered.
    const senders = Array.from({ length: 25 }, (_, i) => `user${i}@example.com`);
    const c = historyChain([{ data: [], error: null }]);
    await listPriorEmailLogForThreadAndSender("biz", [], senders, makeDb(c) as never);
    const filters = (c.orFn.mock.calls as unknown as string[][]).map((call) => call[0]);
    expect(filters.length).toBeGreaterThan(1);
    for (const filter of filters) {
      expect(filter.match(/\.ilike\./g)?.length ?? 0).toBeLessThanOrEqual(48);
    }
    for (const sender of senders) {
      expect(filters.some((f) => f.includes(`from_email.ilike."${sender}"`))).toBe(true);
    }
  });

  it("keeps other chunks' rows when one sender chunk errors", async () => {
    const outboundRow = {
      ...threadRow("r-out", "2026-11-19T09:00:00Z"),
      direction: "outbound",
      from_email: "team@example.com",
      to_email: "c@example.com",
      cc_email: null,
      bcc_email: null
    };
    const c = historyChain([
      { data: [], error: null },
      { data: null, error: { message: "chunk boom" } },
      { data: [outboundRow], error: null }
    ]);
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["a@example.com", "b@example.com", "c@example.com"],
      makeDb(c) as never
    );
    expect(rows.map((r) => r.id)).toEqual(["r-out"]);
  });

  it("degrades to no rows when the client throws", async () => {
    const db = {
      from: () => {
        throw "connection reset";
      }
    };
    expect(
      await listPriorEmailLogForThreadAndSender("biz", ["t1"], ["a@x.com"], db as never)
    ).toEqual([]);
  });

  it("treats a null payload as no rows", async () => {
    const c = historyChain([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    expect(
      await listPriorEmailLogForThreadAndSender("biz", ["t1"], ["a@x.com"], makeDb(c) as never)
    ).toEqual([]);
  });

  /**
   * A fake email_log that behaves like Postgres for the sender lookup:
   * text `=` (`.in()`) is case-sensitive, while `ilike` compares
   * case-insensitively with LIKE metacharacters (`%` and `_` wildcards,
   * backslash escapes). The real lookup must compare in the database with
   * an escaped exact ilike, or the relationship hint loses prior mail
   * stored under provider casing.
   */
  function caseSensitiveEmailLogDb() {
    const rows: Array<Record<string, unknown>> = [];
    let nextId = 1;
    const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Apply LIKE semantics to a pattern: \x is a literal x, % matches any
    // run, _ matches one character, everything else is literal. The
    // comparison itself is case-insensitive, like Postgres ilike.
    const likeMatches = (pattern: string, value: string): boolean => {
      let re = "^";
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) {
          i++;
          re += escapeRegExp(pattern[i]);
        } else if (ch === "%") {
          re += ".*";
        } else if (ch === "_") {
          re += ".";
        } else {
          re += escapeRegExp(ch);
        }
      }
      return new RegExp(`${re}$`, "i").test(value);
    };
    const from = () => ({
      insert: (values: Record<string, unknown>) => {
        const row = {
          id: `elog-${nextId++}`,
          created_at: "2026-11-19T10:00:00Z",
          ...values
        };
        rows.push(row);
        const selected = { data: { id: row.id }, error: null };
        return {
          select: () => ({
            single: () => Promise.resolve(selected),
            maybeSingle: () => Promise.resolve(selected)
          })
        };
      },
      select: (_columns: string) => {
        const eqs: Array<[string, unknown]> = [];
        const ins: Array<[string, unknown[]]> = [];
        const ors: Array<[string, string]> = [];
        const chain = {
          eq: (col: string, val: unknown) => {
            eqs.push([col, val]);
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            ins.push([col, vals]);
            return chain;
          },
          or: (filter: string) => {
            // from_email.ilike."pattern",from_email.ilike."pattern":
            // unescape the filter grammar (\" and \\) back to the LIKE
            // pattern, one arm per sender.
            for (const m of filter.matchAll(/([A-Za-z_]+)\.ilike\.("(?:[^"\\]|\\.)*")/g)) {
              ors.push([m[1], m[2].slice(1, -1).replace(/\\(.)/g, "$1")]);
            }
            return chain;
          },
          order: () => chain,
          limit: (n: number) => {
            // Honor the newest-first ordering and the row cap, like
            // PostgREST, so cap-eviction bugs are visible in tests.
            const out = rows
              .filter(
                (r) =>
                  eqs.every(([c, v]) => r[c] === v) &&
                  ins.every(([c, vs]) => (vs as unknown[]).includes(r[c])) &&
                  (ors.length === 0 ||
                    ors.some(([c, pattern]) => likeMatches(pattern, String(r[c] ?? ""))))
              )
              .sort((a, b) =>
                String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
              )
              .slice(0, n);
            return Promise.resolve({ data: out, error: null });
          }
        };
        return chain;
      }
    });
    return { from, rows };
  }

  it("finds a row stored with mixed-case from_email when queried lowercase", async () => {
    // NCPO, PR #2298 round 5: the row sits in prod with provider casing
    // (recordInboundTriggerEmail stores from_email as sent), so seed it
    // mixed-case directly instead of through the writer. The lookup must
    // compare case-insensitively in the database: round 4 lowercased only
    // the bind values and used a case-sensitive `.in()`, so this failed
    // on e3421ced.
    const db = caseSensitiveEmailLogDb();
    db.rows.push({
      id: "elog-1",
      business_id: "biz",
      thread_id: "t-other",
      direction: "inbound",
      from_email: "Luis@Agency.example.com",
      subject: "Earlier idea",
      body_preview: "First note.",
      provider_message_id: "m-early",
      created_at: "2026-11-17T10:00:00Z"
    });
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["luis@agency.example.com"],
      db as never
    );
    expect(rows.map((r) => r.id)).toEqual(["elog-1"]);
  });

  it("does not match a different address that merely contains the sender", async () => {
    // The ilike must be exact, not a substring: "xluis@agency.example.com"
    // and "luis@agency.example.com.evil.com" are different mailboxes.
    const db = caseSensitiveEmailLogDb();
    db.rows.push(
      {
        id: "elog-1",
        business_id: "biz",
        thread_id: "t-other",
        direction: "inbound",
        from_email: "xluis@agency.example.com",
        subject: "Other mailbox",
        body_preview: "Not Luis.",
        provider_message_id: "m-x",
        created_at: "2026-11-17T10:00:00Z"
      },
      {
        id: "elog-2",
        business_id: "biz",
        thread_id: "t-other",
        direction: "inbound",
        from_email: "luis@agency.example.com.evil.com",
        subject: "Other mailbox",
        body_preview: "Not Luis either.",
        provider_message_id: "m-evil",
        created_at: "2026-11-17T10:00:00Z"
      }
    );
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["luis@agency.example.com"],
      db as never
    );
    expect(rows).toEqual([]);
  });

  it("stores from_email with its original casing", async () => {
    // NCPO, PR #2298 round 5: round 4 lowercased from_email on write,
    // which mangled 'Name <address>' display names on the Emails page and
    // activity feed. Both writers keep provider casing now.
    const db = caseSensitiveEmailLogDb();
    await recordInboundTriggerEmail(
      {
        businessId: "biz",
        fromEmail: "Luis@Agency.example.com",
        subject: "Re: idea",
        bodyText: "Hello",
        flowId: "flow-1",
        runId: null,
        providerMessageId: "m-luis"
      },
      db as never
    );
    expect(db.rows[0]?.from_email).toBe("Luis@Agency.example.com");
    await recordTenantMailboxInbound(
      {
        businessId: "biz",
        toEmail: "amy@newcoworker.com",
        fromEmail: "Luis <Luis@Agency.example.com>",
        subject: "Re: idea",
        bodyText: "Hello"
      },
      db as never
    );
    expect(db.rows[1]?.from_email).toBe("Luis <Luis@Agency.example.com>");
  });

  it("finds outbound rows addressed to the sender, and only those", async () => {
    // The relationship hint counts our outbound mail to the sender
    // separately from their inbound mail; a one-way automated sender has
    // none. Recipient fields are CSV / display-name strings.
    const db = caseSensitiveEmailLogDb();
    const row = (over: Record<string, unknown>) => ({
      business_id: "biz",
      thread_id: "t-other",
      subject: "Re: hello",
      body_preview: "Hello.",
      created_at: "2026-11-18T10:00:00Z",
      ...over
    });
    db.rows.push(
      row({
        id: "elog-in",
        direction: "inbound",
        from_email: "billing@example.com",
        to_email: "team@example.com",
        provider_message_id: "m-in"
      }),
      row({
        id: "elog-out-to",
        direction: "outbound",
        from_email: "team@example.com",
        to_email: "Billing <billing@example.com>, other@example.com",
        provider_message_id: "m-out-to"
      }),
      row({
        id: "elog-out-cc",
        direction: "outbound",
        from_email: "team@example.com",
        to_email: "other@example.com",
        cc_email: "billing@example.com",
        provider_message_id: "m-out-cc"
      }),
      row({
        id: "elog-out-bcc",
        direction: "outbound",
        from_email: "team@example.com",
        to_email: "other@example.com",
        bcc_email: "billing@example.com",
        provider_message_id: "m-out-bcc"
      }),
      // A different mailbox that merely ends with the sender address.
      row({
        id: "elog-out-suffix",
        direction: "outbound",
        from_email: "team@example.com",
        to_email: "xbilling@example.com",
        provider_message_id: "m-out-suffix"
      }),
      // Inbound mail cc'ing the sender is not our outbound evidence.
      row({
        id: "elog-in-cc",
        direction: "inbound",
        from_email: "someone@example.com",
        to_email: "team@example.com",
        cc_email: "billing@example.com",
        provider_message_id: "m-in-cc"
      })
    );
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["billing@example.com"],
      db as never
    );
    expect(rows.map((r) => r.id).sort()).toEqual([
      "elog-in",
      "elog-out-bcc",
      "elog-out-cc",
      "elog-out-to"
    ]);
    const outbound = rows.find((r) => r.id === "elog-out-to");
    expect(outbound?.to_email).toContain("billing@example.com");
  });

  it("does not let newer inbound volume evict the outbound reply evidence", async () => {
    // The relationship hint's outbound evidence must survive a sender who
    // has since sent more inbound mail than the shared row cap: querying
    // both directions under one newest-50 cap drops the older outbound
    // reply and falsely reads a real correspondent as one-way.
    const db = caseSensitiveEmailLogDb();
    for (let i = 0; i < 60; i++) {
      db.rows.push({
        id: `elog-in-${i}`,
        business_id: "biz",
        thread_id: "t-other",
        direction: "inbound",
        from_email: "billing@example.com",
        to_email: "team@example.com",
        subject: "Receipt",
        body_preview: "Paid.",
        provider_message_id: `m-in-${i}`,
        created_at: `2026-11-19T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`
      });
    }
    db.rows.push({
      id: "elog-out-old",
      business_id: "biz",
      thread_id: "t-other",
      direction: "outbound",
      from_email: "team@example.com",
      to_email: "billing@example.com",
      subject: "Re: hello",
      body_preview: "Thanks.",
      provider_message_id: "m-out-old",
      created_at: "2026-11-01T10:00:00Z"
    });
    const rows = await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["billing@example.com"],
      db as never
    );
    expect(rows.map((r) => r.id)).toContain("elog-out-old");
  });

  it("queries the sender axis with an escaped exact ilike", async () => {
    // NCPO, PR #2298 round 5: the comparison happens in the database.
    // The pattern keeps the query casing (ilike is case-insensitive) and
    // escapes LIKE metacharacters, so joe_smith does not wildcard-match
    // joeXsmith.
    const c = historyChain([{ data: [], error: null }]);
    await listPriorEmailLogForThreadAndSender(
      "biz",
      [],
      ["Luis@Agency.example.com"],
      makeDb(c) as never
    );
    expect((c.orFn.mock.calls as unknown as string[][])[0][0]).toContain(
      'from_email.ilike."Luis@Agency.example.com"'
    );
    expect(c.inFn).not.toHaveBeenCalled();

    const c2 = historyChain([{ data: [], error: null }]);
    await listPriorEmailLogForThreadAndSender("biz", [], ["joe_smith@x.com"], makeDb(c2) as never);
    const orArgs2 = (c2.orFn.mock.calls as unknown as string[][]).map((call) => call[0]);
    expect(orArgs2[0]).toContain('from_email.ilike."joe\\\\_smith@x.com"');
    expect(orArgs2[1]).toContain('to_email.ilike."joe\\\\_smith@x.com"');
  });
});
