import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...args: unknown[]) => defaultClient(...args)
}));

const vpsMode = vi.fn(async (..._args: unknown[]) => false);
const readMoved = vi.fn(async (..._args: unknown[]) => [] as unknown[]);
vi.mock("@/lib/residency/read", async () => {
  const actual = await vi.importActual<typeof import("@/lib/residency/read")>("@/lib/residency/read");
  return {
    ...actual,
    isVpsReadMode: (...args: unknown[]) => vpsMode(...args),
    readMovedRows: (...args: unknown[]) => readMoved(...args)
  };
});

import { listEmailLogPage } from "@/lib/db/email-log";
import { listAiFlowRunsPage } from "@/lib/ai-flows/db";
import { listWebchatSessionPage } from "@/lib/webchat/db";
import { listMessengerConversationPage } from "@/lib/messenger/db";
import {
  getLedgerBookingById,
  listLedgerBookingsPage,
  listUpcomingBookingsPage
} from "@/lib/booking-page/db";
import { encodeKeysetCursor } from "@/lib/dashboard/keyset";

type Chain = {
  api: Record<string, ReturnType<typeof vi.fn>>;
  calls: Array<{ method: string; args: unknown[] }>;
};

function flex(result: { data: unknown; error: { message: string } | null }): Chain {
  const calls: Chain["calls"] = [];
  const api: Chain["api"] = {};
  for (const method of ["select", "eq", "is", "not", "neq", "in", "contains", "or", "order", "gte", "lt"]) {
    api[method] = vi.fn((...args: unknown[]) => {
      calls.push({ method, args });
      return api;
    });
  }
  api.limit = vi.fn((...args: unknown[]) => {
    calls.push({ method: "limit", args });
    return Promise.resolve(result);
  });
  api.maybeSingle = vi.fn((...args: unknown[]) => {
    calls.push({ method: "maybeSingle", args });
    return Promise.resolve(result);
  });
  return { api, calls };
}

function scripted(results: Array<{ data: unknown; error: { message: string } | null }>) {
  const chains: Chain[] = [];
  const db = {
    from: vi.fn(() => {
      const chain = flex(results.shift() ?? { data: [], error: null });
      chains.push(chain);
      return chain.api;
    })
  };
  return { db, chains };
}

const MAIL = {
  id: "mail-1",
  business_id: "biz",
  direction: "inbound",
  to_email: "owner@example.com",
  from_email: "lead@example.com",
  subject: "Hello",
  body_preview: "body",
  source: "tenant_mailbox_inbound",
  run_id: null,
  flow_id: null,
  provider_message_id: null,
  created_at: "2026-08-01T00:00:00.000Z",
  importance: 4
};

beforeEach(() => {
  defaultClient.mockReset();
  vpsMode.mockReset();
  vpsMode.mockResolvedValue(false);
  readMoved.mockReset();
});

describe("listEmailLogPage", () => {
  it("pages newest mail, searches, and clamps the page size", async () => {
    const extra = { ...MAIL, id: "mail-2", created_at: "2026-07-01T00:00:00.000Z" };
    const { db, chains } = scripted([{ data: [MAIL, extra], error: null }]);
    const page = await listEmailLogPage(
      "biz",
      {
        limit: 1,
        query: "hello",
        ourAddress: "Owner@Example.com",
        cursor: encodeKeysetCursor(MAIL.created_at, "mail-9"),
        inbox: true,
        excludeSources: ["notification"]
      },
      db as never
    );
    expect(page.rows.map((row) => row.id)).toEqual(["mail-1"]);
    expect(page.nextCursor).toBe(`${MAIL.created_at}|mail-1`);
    const mailboxOr = chains[0]?.calls.find(
      (call) => call.method === "or" && String(call.args[0]).includes("direction.eq.outbound")
    );
    const mailboxFilter = String(mailboxOr?.args[0]);
    expect(mailboxFilter).toContain('from_email.ilike."owner@example.com"');
    expect(mailboxFilter).toContain('from_email.ilike."%<owner@example.com>"');
    expect(mailboxFilter).toContain('from_email.ilike."owner@example.com,%"');
    expect(mailboxFilter).toContain('from_email.ilike."%,owner@example.com"');
    expect(mailboxFilter).toContain('from_email.ilike."%,owner@example.com,%"');
    expect(mailboxFilter).toContain('from_email.ilike."%, owner@example.com"');
    expect(mailboxFilter).toContain('from_email.ilike."%, owner@example.com,%"');
    expect(mailboxFilter).toContain('to_email.ilike."%, owner@example.com,%"');
    expect(mailboxFilter).not.toContain("from_email.eq.");
    expect(mailboxFilter).not.toContain('"%owner@example.com%"');
    expect(chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([2]);

    const wide = scripted([{ data: null, error: null }]);
    const empty = await listEmailLogPage("biz", { limit: 9999, dir: "asc" }, wide.db as never);
    expect(empty).toEqual({ rows: [], nextCursor: null });
    expect(wide.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([101]);

    const tiny = scripted([{ data: [], error: null }]);
    await listEmailLogPage("biz", { limit: 0 }, tiny.db as never);
    expect(tiny.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([2]);

    const nan = scripted([{ data: [], error: null }]);
    await listEmailLogPage("biz", { limit: Number.NaN }, nan.db as never);
    expect(nan.chains[0]?.calls.find((call) => call.method === "limit")?.args[0]).toBe(41);
  });

  it("stops when a created_at cursor is already on the null tail", async () => {
    const { db } = scripted([]);
    const page = await listEmailLogPage(
      "biz",
      { cursor: encodeKeysetCursor("", "mail-1"), sort: "created_at" },
      db as never
    );
    expect(page).toEqual({ rows: [], nextCursor: null });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("sorts subject with blank subjects last and importance as a number", async () => {
    const full = scripted([
      {
        data: [
          { ...MAIL, subject: "Alpha" },
          { ...MAIL, id: "mail-2", subject: "Beta" }
        ],
        error: null
      }
    ]);
    const subjects = await listEmailLogPage("biz", { sort: "subject", limit: 1 }, full.db as never);
    expect(subjects.rows).toHaveLength(1);
    expect(subjects.nextCursor).toContain("Alpha|mail-1");
    expect(full.chains[0]?.calls.some((call) => call.method === "neq")).toBe(true);

    const tail = scripted([
      { data: [{ ...MAIL, subject: "" }], error: null },
      { data: [{ ...MAIL, id: "mail-blank", subject: null }], error: null }
    ]);
    const filled = await listEmailLogPage("biz", { sort: "subject", limit: 2, query: "" }, tail.db as never);
    expect(filled.rows.map((row) => row.id)).toEqual(["mail-1", "mail-blank"]);

    const nullPhase = scripted([{ data: [{ ...MAIL, id: "mail-z", subject: null }], error: null }]);
    const walked = await listEmailLogPage(
      "biz",
      { sort: "subject", cursor: encodeKeysetCursor("", "mail-a") },
      nullPhase.db as never
    );
    expect(walked.rows.map((row) => row.id)).toEqual(["mail-z"]);
    expect(nullPhase.chains[0]?.calls.some((call) => call.method === "or" && String(call.args[0]).includes("id.gt."))).toBe(true);

    const scored = scripted([{ data: [{ ...MAIL, importance: 0 }, { ...MAIL, id: "mail-2", importance: 9 }], error: null }]);
    const importance = await listEmailLogPage(
      "biz",
      { sort: "importance", dir: "asc", limit: 1, cursor: encodeKeysetCursor("5", "mail-0") },
      scored.db as never
    );
    expect(importance.nextCursor).toBe("0|mail-1");
    const olderScore = scripted([{ data: [{ ...MAIL, importance: 1 }], error: null }]);
    await listEmailLogPage(
      "biz",
      { sort: "importance", dir: "desc", limit: 1, cursor: encodeKeysetCursor("5", "mail-0") },
      olderScore.db as never
    );
    expect(
      olderScore.chains[0]?.calls.some(
        (call) => call.method === "or" && String(call.args[0]).includes("importance.lt.5")
      )
    ).toBe(true);
    expect(scored.chains[0]?.calls.some((call) => call.method === "or" && String(call.args[0]).includes("importance.gt.5"))).toBe(true);

    const brokenValues = scripted([{ data: null, error: { message: "subject down" } }]);
    await expect(listEmailLogPage("biz", { sort: "subject" }, brokenValues.db as never)).rejects.toThrow(
      "listEmailLogPage: subject down"
    );
    const brokenNulls = scripted([{ data: null, error: { message: "tail down" } }]);
    await expect(
      listEmailLogPage("biz", { sort: "importance", cursor: encodeKeysetCursor("", "mail-a") }, brokenNulls.db as never)
    ).rejects.toThrow("listEmailLogPage: tail down");
  });

  it("applies the remaining central filters, an unknown mailbox, and query errors", async () => {
    const { db, chains } = scripted([{ data: [], error: null }]);
    await listEmailLogPage(
      "biz",
      {
        direction: "outbound",
        inbox: false,
        unreadOnly: true,
        folder: "Sales",
        label: "Sales",
        sources: ["ai_flow"],
        ourAddress: ""
      },
      db as never
    );
    const methods = chains[0]?.calls.map((call) => call.method) ?? [];
    expect(methods).toEqual(expect.arrayContaining(["not", "in", "contains", "eq"]));

    const broken = scripted([{ data: null, error: { message: "mail down" } }]);
    await expect(listEmailLogPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listEmailLogPage: mail down"
    );

    const fallback = scripted([{ data: [], error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(listEmailLogPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });

    const blankSubject = scripted([
      {
        data: [
          { ...MAIL, subject: "" },
          { ...MAIL, id: "mail-2", subject: "Zed" }
        ],
        error: null
      }
    ]);
    const blanks = await listEmailLogPage("biz", { sort: "subject", limit: 1 }, blankSubject.db as never);
    expect(blanks.nextCursor).toBe("|mail-1");

    const nullData = scripted([
      { data: null, error: null },
      {
        data: [
          { ...MAIL, importance: null },
          { ...MAIL, id: "mail-2", importance: null }
        ],
        error: null
      }
    ]);
    const fromNulls = await listEmailLogPage(
      "biz",
      { sort: "importance", limit: 1, cursor: encodeKeysetCursor("high", "mail-0") },
      nullData.db as never
    );
    expect(fromNulls.nextCursor).toBe("|mail-1");

    const nullTail = scripted([{ data: null, error: null }]);
    const tailOnly = await listEmailLogPage(
      "biz",
      { sort: "subject", cursor: encodeKeysetCursor("", "mail-a"), limit: 1 },
      nullTail.db as never
    );
    expect(tailOnly.rows).toEqual([]);
  });

  it("reads a residency box, including the null tail of a subject sort", async () => {
    vpsMode.mockResolvedValue(true);
    readMoved.mockResolvedValueOnce([{ ...MAIL, id: "box-1" }, { ...MAIL, id: "box-2" }]);
    const first = await listEmailLogPage(
      "biz",
      {
        limit: 1,
        query: "lead",
        ourAddress: "owner@example.com",
        cursor: encodeKeysetCursor(MAIL.created_at, "box-0"),
        direction: "inbound",
        unreadOnly: true,
        folder: "Sales",
        sources: ["tenant_mailbox_inbound"],
        excludeSources: ["notification"],
        label: "Sales",
        dir: "asc"
      },
      {} as never
    );
    expect(first.rows.map((row) => row.id)).toEqual(["box-1"]);
    expect(first.nextCursor).toContain("box-1");
    expect(readMoved).toHaveBeenCalledWith(
      "biz",
      expect.objectContaining({ table: "email_log", limit: 2 })
    );
    const boxFilters = readMoved.mock.calls[0]?.[1] as {
      filters: Array<{ or?: Array<Array<{ column: string; op: string; value: string }>> }>;
    };
    const mailbox = boxFilters.filters.find((filter) =>
      filter.or?.some(
        (arm) =>
          arm.some((cond) => cond.column === "direction") &&
          arm.some((cond) => cond.column === "from_email" || cond.column === "to_email")
      )
    );
    expect(mailbox?.or).toEqual(
      expect.arrayContaining([
        [
          { column: "direction", op: "eq", value: "outbound" },
          { column: "from_email", op: "ilike", value: "owner@example.com" }
        ],
        [
          { column: "direction", op: "eq", value: "inbound" },
          { column: "to_email", op: "ilike", value: "%, owner@example.com,%" }
        ]
      ])
    );
    expect(mailbox?.or?.some((arm) => arm.some((cond) => cond.op === "eq" && cond.column === "from_email"))).toBe(
      false
    );
    expect(mailbox?.or?.some((arm) => arm.some((cond) => cond.value === "%owner@example.com%"))).toBe(false);

    readMoved.mockResolvedValueOnce([]);
    const none = await listEmailLogPage("biz", { ourAddress: "", inbox: true }, {} as never);
    expect(none.nextCursor).toBeNull();

    readMoved.mockResolvedValueOnce([{ ...MAIL, subject: "Kept" }]);
    readMoved.mockResolvedValueOnce([{ ...MAIL, id: "blank", subject: "" }]);
    const subjects = await listEmailLogPage("biz", { sort: "subject", limit: 2 }, {} as never);
    expect(subjects.rows.map((row) => row.id)).toEqual(["mail-1", "blank"]);

    readMoved.mockResolvedValueOnce([{ ...MAIL, importance: 3 }]);
    readMoved.mockResolvedValueOnce([{ ...MAIL, id: "unscored", importance: null }]);
    const scores = await listEmailLogPage(
      "biz",
      { sort: "importance", cursor: encodeKeysetCursor("2", "mail-0") },
      {} as never
    );
    expect(scores.rows.length).toBeGreaterThan(0);

    readMoved.mockResolvedValueOnce([]);
    const walked = await listEmailLogPage(
      "biz",
      { sort: "importance", cursor: encodeKeysetCursor("", "mail-a") },
      {} as never
    );
    const blankCursor = await listEmailLogPage(
      "biz",
      { cursor: encodeKeysetCursor("", "mail-z"), inbox: false },
      {} as never
    );
    expect(blankCursor).toEqual({ rows: [], nextCursor: null });

    readMoved.mockResolvedValueOnce([
      { ...MAIL, subject: "Kept" },
      { ...MAIL, id: "mail-2", subject: "" }
    ]);
    const subjectCursor = await listEmailLogPage("biz", { sort: "subject", limit: 1 }, {} as never);
    expect(subjectCursor.nextCursor).toContain("Kept");

    readMoved.mockResolvedValueOnce([
      { ...MAIL, subject: "" },
      { ...MAIL, id: "mail-2", subject: "Zed" }
    ]);
    const blankSubject = await listEmailLogPage("biz", { sort: "subject", limit: 1 }, {} as never);
    expect(blankSubject.nextCursor).toBe("|mail-1");

    readMoved.mockResolvedValueOnce([
      { ...MAIL, importance: 3 },
      { ...MAIL, id: "mail-2", importance: 1 }
    ]);
    const scoreCursor = await listEmailLogPage("biz", { sort: "importance", limit: 1 }, {} as never);
    expect(scoreCursor.nextCursor).toBe("3|mail-1");

    readMoved.mockResolvedValueOnce([
      { ...MAIL, importance: null },
      { ...MAIL, id: "mail-2", importance: null }
    ]);
    const nullScore = await listEmailLogPage(
      "biz",
      { sort: "importance", cursor: encodeKeysetCursor("", "mail-a"), limit: 1 },
      {} as never
    );
    expect(nullScore.nextCursor).toBe("|mail-1");

    expect(walked.rows).toEqual([]);
    const nullCall = readMoved.mock.calls.at(-1)?.[1] as { filters: Array<{ column?: string; op?: string }> };
    expect(nullCall.filters).toEqual(
      expect.arrayContaining([
        { column: "importance", op: "is", value: null },
        { column: "id", op: "gt", value: "mail-a" }
      ])
    );
  });
});

describe("listAiFlowRunsPage", () => {
  it("pages runs by created_at and id", async () => {
    const row = { id: "run-1", created_at: "2026-08-02T00:00:00.000Z", flow_id: "flow-1" };
    const { db, chains } = scripted([{ data: [row, { ...row, id: "run-2" }], error: null }]);
    const page = await listAiFlowRunsPage(
      "biz",
      {
        flowId: "flow-1",
        status: "done",
        cursor: encodeKeysetCursor(row.created_at, "run-9"),
        limit: 1,
        dir: "asc"
      },
      db as never
    );
    expect(page.rows).toEqual([row]);
    expect(page.nextCursor).toBe(`${row.created_at}|run-1`);
    expect(chains[0]?.calls.some((call) => call.method === "eq" && call.args[0] === "flow_id")).toBe(true);
    expect(chains[0]?.calls.some((call) => call.method === "eq" && call.args[0] === "status")).toBe(true);

    const empty = scripted([{ data: null, error: null }]);
    await expect(listAiFlowRunsPage("biz", { limit: 0 }, empty.db as never)).resolves.toEqual({
      rows: [],
      nextCursor: null
    });
    const broken = scripted([{ data: null, error: { message: "runs down" } }]);
    await expect(listAiFlowRunsPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listAiFlowRunsPage: runs down"
    );
  });
});

describe("listWebchatSessionPage", () => {
  it("keeps the message count and a keyset cursor", async () => {
    const row = {
      id: "sess-1",
      last_seen_at: "2026-08-03T00:00:00.000Z",
      visitor_name: "Ada",
      visitor_email: null,
      visitor_phone: null,
      webchat_messages: [{ count: 2 }]
    };
    const { db, chains } = scripted([
      { data: [row, { ...row, id: "sess-2", webchat_messages: null }], error: null }
    ]);
    const page = await listWebchatSessionPage(
      "biz",
      { limit: 1, query: "Ada", cursor: encodeKeysetCursor(row.last_seen_at, "sess-0") },
      db as never
    );
    expect(page.rows[0]).toMatchObject({ id: "sess-1", message_count: 2 });
    expect(page.nextCursor).toContain("sess-1");
    expect(chains[0]?.calls.filter((call) => call.method === "or")).toHaveLength(2);

    const odd = scripted([
      {
        data: [
          { ...row, webchat_messages: [{}] },
          { ...row, id: "sess-3", webchat_messages: [{ count: "nope" }] }
        ],
        error: null
      }
    ]);
    const counted = await listWebchatSessionPage("biz", { limit: 500 }, odd.db as never);
    expect(counted.rows[0]?.message_count).toBe(0);
    expect(odd.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([101]);

    const broken = scripted([{ data: null, error: { message: "chat down" } }]);
    await expect(listWebchatSessionPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listWebchatSessionPage: chat down"
    );
    const fallback = scripted([{ data: null, error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(listWebchatSessionPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });
  });
});

describe("listMessengerConversationPage", () => {
  it("filters a platform and pages the threads", async () => {
    const row = {
      id: "conv-1",
      last_user_message_at: "2026-08-04T00:00:00.000Z",
      display_name: "Ada",
      contact_phone: null,
      psid: "123456",
      platform: "whatsapp",
      messenger_messages: [{ count: 1 }]
    };
    const { db, chains } = scripted([
      { data: [row, { ...row, id: "conv-2", messenger_messages: null }], error: null }
    ]);
    const page = await listMessengerConversationPage(
      "biz",
      { platform: "whatsapp", query: "Ada", cursor: encodeKeysetCursor(row.last_user_message_at, "conv-0"), limit: 1 },
      db as never
    );
    expect(page.rows[0]).toMatchObject({ id: "conv-1", message_count: 1 });
    expect(page.nextCursor).toContain("conv-1");
    expect(chains[0]?.calls.some((call) => call.method === "eq" && call.args[0] === "platform")).toBe(true);

    const odd = scripted([
      {
        data: [
          { ...row, messenger_messages: [{}] },
          { ...row, id: "conv-3", messenger_messages: [{ count: "nope" }] }
        ],
        error: null
      }
    ]);
    expect((await listMessengerConversationPage("biz", {}, odd.db as never)).rows[0]?.message_count).toBe(0);

    const broken = scripted([{ data: null, error: { message: "dm down" } }]);
    await expect(listMessengerConversationPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listMessengerConversationPage: dm down"
    );
    const fallback = scripted([{ data: null, error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(listMessengerConversationPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });
  });
});

describe("listUpcomingBookingsPage", () => {
  it("pages confirmed bookings soonest first", async () => {
    const row = { id: "book-1", attendee_key: "phone:+1555", start_at: "2026-12-01T00:00:00.000Z" };
    const { db, chains } = scripted([{ data: [row, { ...row, id: "book-2" }], error: null }]);
    const page = await listUpcomingBookingsPage(
      "biz",
      { limit: 1, query: "1555", cursor: encodeKeysetCursor(row.start_at, "book-0") },
      db as never
    );
    expect(page.rows).toEqual([row]);
    expect(page.nextCursor).toBe(`${row.start_at}|book-1`);
    expect(chains[0]?.calls.some((call) => call.method === "gte")).toBe(true);
    expect(chains[0]?.calls.some((call) => call.method === "not")).toBe(true);
    const selected = chains[0]?.calls.find((call) => call.method === "select")?.args[0];
    expect(selected).toContain("attendee_name");
    expect(selected).toContain("attendee_email");
    expect(selected).toContain("attendance_status");
    expect(selected).toContain("meeting_type_id");

    const empty = scripted([{ data: null, error: null }]);
    await expect(listUpcomingBookingsPage("biz", { limit: 0 }, empty.db as never)).resolves.toEqual({
      rows: [],
      nextCursor: null
    });
    const broken = scripted([{ data: null, error: { message: "book down" } }]);
    await expect(listUpcomingBookingsPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listUpcomingBookingsPage: book down"
    );
    const fallback = scripted([{ data: [], error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(listUpcomingBookingsPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });
  });
});

describe("listLedgerBookingsPage", () => {
  const row = {
    id: "book-1",
    attendee_key: "phone:+1555",
    start_at: "2026-12-01T00:00:00.000Z",
    meeting_type_id: "mt-1"
  };

  it("pages a window soonest first, with attendee search and a keyset cursor", async () => {
    const { db, chains } = scripted([{ data: [row, { ...row, id: "book-2" }], error: null }]);
    const page = await listLedgerBookingsPage(
      "biz",
      {
        limit: 1,
        query: "1555",
        cursor: encodeKeysetCursor(row.start_at, "book-0"),
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-12-31T00:00:00.000Z"
      },
      db as never
    );
    expect(page.rows).toEqual([row]);
    expect(page.nextCursor).toBe(`${row.start_at}|book-1`);
    const calls = chains[0]?.calls ?? [];
    expect(calls.find((call) => call.method === "select")?.args[0]).toContain("meeting_type_id");
    expect(calls.find((call) => call.method === "gte")?.args).toEqual([
      "start_at",
      "2026-11-01T00:00:00.000Z"
    ]);
    expect(calls.find((call) => call.method === "lt")?.args).toEqual([
      "start_at",
      "2026-12-31T00:00:00.000Z"
    ]);
    const orCalls = calls.filter((call) => call.method === "or");
    expect(orCalls).toHaveLength(2);
    const searchOr = String(orCalls[0]?.args[0]);
    expect(searchOr).toContain("attendee_key.ilike.");
    expect(searchOr).toContain("attendee_name.ilike.");
    expect(searchOr).toContain("attendee_email.ilike.");
    expect(calls.find((call) => call.method === "limit")?.args).toEqual([2]);
    expect(calls.find((call) => call.method === "not" && call.args[0] === "event_id")).toBeDefined();
  });

  it("defaults to upcoming from now, clamps the limit, and reads an empty page", async () => {
    const wide = scripted([{ data: [row], error: null }]);
    const widePage = await listLedgerBookingsPage("biz", { limit: 500 }, wide.db as never);
    expect(widePage).toEqual({ rows: [row], nextCursor: null });
    expect(wide.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([101]);
    expect(wide.chains[0]?.calls.some((call) => call.method === "lt")).toBe(false);
    const gte = wide.chains[0]?.calls.find((call) => call.method === "gte")?.args[1];
    expect(typeof gte).toBe("string");
    expect(Math.abs(Date.parse(String(gte)) - Date.now())).toBeLessThan(5000);

    const clamped = scripted([{ data: null, error: null }]);
    await expect(listLedgerBookingsPage("biz", { limit: 0, from: null, to: null }, clamped.db as never)).resolves.toEqual({
      rows: [],
      nextCursor: null
    });
    expect(clamped.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([2]);

    const blank = scripted([{ data: [], error: null }]);
    await expect(
      listLedgerBookingsPage("biz", { query: "   ", cursor: "not-a-cursor" }, blank.db as never)
    ).resolves.toEqual({ rows: [], nextCursor: null });
    expect(blank.chains[0]?.calls.some((call) => call.method === "or")).toBe(false);
    expect(blank.chains[0]?.calls.find((call) => call.method === "limit")?.args).toEqual([41]);
  });

  it("throws the ledger error and falls back to the service client", async () => {
    const broken = scripted([{ data: null, error: { message: "book down" } }]);
    await expect(listLedgerBookingsPage("biz", {}, broken.db as never)).rejects.toThrow(
      "listLedgerBookingsPage: book down"
    );
    const fallback = scripted([{ data: [], error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(listLedgerBookingsPage("biz")).resolves.toEqual({ rows: [], nextCursor: null });
    expect(defaultClient).toHaveBeenCalled();
  });
});

describe("getLedgerBookingById", () => {
  const row = {
    id: "book-1",
    attendee_key: "phone:+1555",
    start_at: "2026-12-01T00:00:00.000Z",
    meeting_type_id: null
  };

  it("returns one confirmed booking for this business", async () => {
    const { db, chains } = scripted([{ data: row, error: null }]);
    await expect(getLedgerBookingById("biz", "book-1", db as never)).resolves.toEqual(row);
    const calls = chains[0]?.calls ?? [];
    expect(calls.find((call) => call.method === "select")?.args[0]).toContain("meeting_type_id");
    expect(calls.filter((call) => call.method === "eq").map((call) => call.args)).toEqual([
      ["business_id", "biz"],
      ["id", "book-1"]
    ]);
    expect(calls.find((call) => call.method === "not" && call.args[0] === "event_id")).toBeDefined();
    expect(calls.find((call) => call.method === "maybeSingle")).toBeDefined();
  });

  it("returns null when the row is missing, throws on a read error, and uses the service client", async () => {
    const missing = scripted([{ data: null, error: null }]);
    await expect(getLedgerBookingById("biz", "missing", missing.db as never)).resolves.toBeNull();

    const broken = scripted([{ data: null, error: { message: "book down" } }]);
    await expect(getLedgerBookingById("biz", "book-1", broken.db as never)).rejects.toThrow(
      "getLedgerBookingById: book down"
    );

    const fallback = scripted([{ data: row, error: null }]);
    defaultClient.mockResolvedValueOnce(fallback.db);
    await expect(getLedgerBookingById("biz", "book-1")).resolves.toEqual(row);
    expect(defaultClient).toHaveBeenCalled();
  });
});
