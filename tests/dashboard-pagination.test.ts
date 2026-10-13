import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/residency/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/residency/read")>();
  return { ...actual, isVpsReadMode: vi.fn(), readMovedRows: vi.fn() };
});

vi.mock("@/lib/db/contact-names", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/contact-names")>();
  return {
    ...actual,
    businessOwnerNumbers: vi.fn(async () => ["+15551110000"]),
    resolveContactNames: vi.fn(async () => new Map())
  };
});

vi.mock("@/lib/db/implicit-contact-owner", () => ({
  resolveImplicitContactOwner: vi.fn(async () => null)
}));

vi.mock("@/lib/db/employees", () => ({
  listTeamMembers: vi.fn(async () => [{ id: "emp-1", name: "Sam" }])
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { resolveContactNames } from "@/lib/db/contact-names";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { listTeamMembers } from "@/lib/db/employees";
import { listCallHistoryPage } from "@/lib/dashboard/call-history";
import { listSmsThreadPage } from "@/lib/dashboard/sms-threads";
import { loadContactDirectoryPage } from "@/lib/dashboard/contact-directory";
import { listDashboardNameOverrides } from "@/lib/dashboard/name-overrides";
import { listDashboardResourcePage } from "@/lib/dashboard/resource-page";
import { encodeKeysetCursor } from "@/lib/dashboard/keyset";

const BIZ = "11111111-1111-4111-8111-111111111111";

function chain(result: { data: unknown; error: { message: string } | null }) {
  const c: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "in", "or", "order", "limit", "ilike", "neq"]) {
    c[method] = vi.fn(() => c);
  }
  c.maybeSingle = vi.fn(async () => result);
  c.then = (onF: (v: unknown) => unknown, onR: (e: unknown) => unknown) =>
    Promise.resolve(result).then(onF, onR);
  return c;
}

function db(handlers: Record<string, { data: unknown; error: { message: string } | null }>) {
  return {
    from: vi.fn((table: string) => chain(handlers[table] ?? { data: [], error: null })),
    rpc: vi.fn(
      async (
        _name?: string,
        _args?: unknown
      ): Promise<{ data: unknown; error: { message: string } | null }> => ({
        data: [],
        error: null
      })
    )
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isVpsReadMode).mockResolvedValue(false);
  vi.mocked(resolveContactNames).mockResolvedValue(new Map());
  vi.mocked(resolveImplicitContactOwner).mockResolvedValue(null);
});

describe("listDashboardNameOverrides", () => {
  it("names the owner and skips a roster row that is the owner number", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: {
        data: [
          { phone_e164: "+15551110000", name: "Also Amy" },
          { phone_e164: "+15552220000", name: "Sam" },
          { phone_e164: "", name: "Nope" }
        ],
        error: null
      }
    });
    const rows = await listDashboardNameOverrides(BIZ, client as never);
    expect(rows).toEqual([
      { e164: "+15551110000", name: "Amy", kind: "owner" },
      { e164: "+15552220000", name: "Sam", kind: "employee" }
    ]);
  });

  it("falls back to Owner when the business has no name, and throws on a read error", async () => {
    const blank = db({
      businesses: { data: { owner_name: "  " }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    expect(await listDashboardNameOverrides(BIZ, blank as never)).toEqual([
      { e164: "+15551110000", name: "Owner", kind: "owner" }
    ]);
    const nullRoster = db({
      businesses: { data: { owner_name: null }, error: null },
      ai_flow_team_members: { data: null, error: null }
    });
    expect(await listDashboardNameOverrides(BIZ, nullRoster as never)).toEqual([
      { e164: "+15551110000", name: "Owner", kind: "owner" }
    ]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce(nullRoster as never);
    expect(await listDashboardNameOverrides(BIZ)).toEqual([
      { e164: "+15551110000", name: "Owner", kind: "owner" }
    ]);
    const broken = db({
      businesses: { data: null, error: { message: "biz down" } }
    });
    await expect(listDashboardNameOverrides(BIZ, broken as never)).rejects.toThrow(/biz down/);
    const team = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: null, error: { message: "team down" } }
    });
    await expect(listDashboardNameOverrides(BIZ, team as never)).rejects.toThrow(/team down/);
  });
});

describe("listCallHistoryPage", () => {
  it("asks SQL for one page past the cursor and keeps the extra row as the next cursor", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({
      data: [
        { id: "a", sort_key: "2026-10-02T00:00:00.000Z", caller_e164: "+1" },
        { id: "b", sort_key: "2026-10-01T00:00:00.000Z", caller_e164: "+1" }
      ],
      error: null
    });
    const page = await listCallHistoryPage(
      BIZ,
      { limit: 1, cursor: encodeKeysetCursor("2026-10-03", "z"), sort: "label", dir: "asc", query: "Amy" },
      client as never
    );
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toBe(encodeKeysetCursor("2026-10-02T00:00:00.000Z", "a"));
    expect(client.rpc).toHaveBeenCalledWith(
      "dashboard_call_history_page",
      expect.objectContaining({ p_limit: 2, p_sort: "label", p_ascending: true, p_query: "Amy" })
    );
  });

  it("throws when the call history function fails, and ignores a non-array payload", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValueOnce({ data: { nope: true }, error: null });
    const empty = await listCallHistoryPage(BIZ, { sort: "nope" }, client as never);
    expect(empty.rows).toEqual([]);
    expect(empty.nextCursor).toBeNull();
    client.rpc.mockResolvedValueOnce({ data: null, error: { message: "rpc down" } });
    await expect(listCallHistoryPage(BIZ, {}, client as never)).rejects.toThrow(/rpc down/);
  });

  it("reads a residency box by number and summary, then overlays names", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(resolveContactNames).mockResolvedValue(
      new Map([["+15553330000", { name: "Pat", kind: "customer" }]]) as never
    );
    vi.mocked(readMovedRows).mockResolvedValue([
      {
        id: "call-1",
        caller_e164: "+15553330000",
        started_at: "2026-09-01T00:00:00.000Z",
        direction: "inbound",
        status: "completed"
      }
    ] as never);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [{ phone_e164: "+15552220000", name: "Sam" }], error: null },
      contacts: { data: [{ customer_e164: "+15553330000" }], error: null }
    });
    const page = await listCallHistoryPage(
      BIZ,
      { query: "Pat", sort: "status", dir: "desc", cursor: encodeKeysetCursor("completed", "zzz") },
      client as never
    );
    expect(page.rows[0]?.display_name).toBe("Pat");
    expect(readMovedRows).toHaveBeenCalled();
    vi.mocked(resolveContactNames).mockRejectedValueOnce(new Error("names"));
    const again = await listCallHistoryPage(BIZ, { sort: "direction" }, client as never);
    expect(again.rows[0]?.badge_kind).toBeNull();
  });

  it("throws when the contact name search fails on the box", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null },
      contacts: { data: null, error: { message: "contacts down" } }
    });
    await expect(
      listCallHistoryPage(BIZ, { query: "Amy" }, client as never)
    ).rejects.toThrow(/contacts down/);
  });

  it("opens its own client and reads every box sort, including a nameless caller", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [{ phone_e164: "+15552220000", name: "Sam" }], error: null },
      contacts: { data: null, error: null }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client as never);
    const opened = await listCallHistoryPage(BIZ, { limit: 0, sort: "nope", query: "  " });
    expect(opened.rows).toEqual([]);

    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(resolveContactNames).mockResolvedValue(
      new Map([["+15559990000", { name: "Pat", kind: "employee" }]]) as never
    );
    vi.mocked(readMovedRows).mockResolvedValue([
      {
        id: "c1",
        caller_e164: "+15552220000",
        started_at: "2026-09-02T00:00:00.000Z",
        direction: "inbound",
        status: "completed"
      },
      {
        id: "c2",
        caller_e164: null,
        started_at: "2026-09-01T00:00:00.000Z",
        direction: "outbound",
        status: "missed"
      },
      {
        id: "c3",
        caller_e164: "+15559990000",
        started_at: "2026-08-01T00:00:00.000Z",
        direction: "inbound",
        status: "completed"
      }
    ] as never);
    const labeled = await listCallHistoryPage(
      BIZ,
      {
        limit: 1,
        sort: "label",
        dir: "asc",
        query: "zzz",
        cursor: encodeKeysetCursor("aaa", "000")
      },
      client as never
    );
    expect(labeled.rows).toHaveLength(1);
    expect(labeled.nextCursor).toEqual(expect.any(String));
    const dated = await listCallHistoryPage(
      BIZ,
      { limit: 1000, sort: "startedAt", cursor: encodeKeysetCursor("", "c0") },
      client as never
    );
    expect(dated.rows.some((row) => row.badge_kind === "employee")).toBe(true);
  });
});

describe("listSmsThreadPage", () => {
  it("returns one central page", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({
      data: [
        {
          e164: "+15550001",
          last_at: "2026-10-02",
          message_count: 2,
          preview: "hi",
          last_status: "done",
          display_name: "Amy",
          badge_kind: "owner",
          sort_key: "2026-10-02"
        }
      ],
      error: null
    });
    const page = await listSmsThreadPage(BIZ, { limit: 10 }, client as never);
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
    client.rpc.mockResolvedValue({
      data: [
        {
          e164: "+15550001",
          last_at: "2026-10-02",
          message_count: 2,
          preview: "hi",
          last_status: "done",
          display_name: "Amy",
          badge_kind: "owner",
          sort_key: "2026-10-02"
        },
        {
          e164: "+15550002",
          last_at: "2026-10-01",
          message_count: 1,
          preview: "older",
          last_status: "done",
          display_name: "Bea",
          badge_kind: null,
          sort_key: "2026-10-01"
        }
      ],
      error: null
    });
    const more = await listSmsThreadPage(BIZ, { limit: 1 }, client as never);
    expect(more.nextCursor).toContain("+15550001");
  });

  it("throws when the thread function fails", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({ data: null, error: { message: "sms down" } });
    await expect(listSmsThreadPage(BIZ, {}, client as never)).rejects.toThrow(/sms down/);
  });

  it("merges box outbound into central inbound and walks the cursor", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({
      data: [
        {
          e164: "+15550001",
          last_at: "2026-10-01",
          message_count: 1,
          preview: "in",
          last_status: "done",
          display_name: "Amy",
          badge_kind: "owner",
          sort_key: "2026-10-01"
        },
        {
          e164: "+15550002",
          last_at: "",
          message_count: 1,
          preview: "blank",
          last_status: "done",
          display_name: "",
          badge_kind: null,
          sort_key: ""
        }
      ],
      error: null
    });
    vi.mocked(readMovedRows).mockResolvedValue([
      { id: "o1", to_e164: "+15550001", body: "out", created_at: "2026-10-03" },
      { id: "o2", to_e164: "+15550009", body: "only out", created_at: "2026-10-02" }
    ] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { query: "out", sort: "messageCount", dir: "asc", cursor: encodeKeysetCursor("0", "+0") },
      client as never
    );
    expect(page.rows.length).toBeGreaterThan(0);
    const named = await listSmsThreadPage(BIZ, { sort: "name", dir: "desc" }, client as never);
    expect(named.rows.some((row) => row.e164 === "+15550009")).toBe(true);
  });

  it("walks a full inbound page and a full outbound scan, then stops at the safety cap", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const full = Array.from({ length: 100 }, (_, i) => ({
      e164: `+1555${String(i).padStart(7, "0")}`,
      last_at: "2026-10-01",
      message_count: 1,
      preview: "in",
      last_status: "done",
      display_name: i === 0 ? "Same" : "Other",
      badge_kind: null,
      sort_key: "2026-10-01"
    }));
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    let inboundCalls = 0;
    client.rpc.mockImplementation(async () => {
      inboundCalls += 1;
      if (inboundCalls === 1) return { data: full, error: null };
      return {
        data: [{ ...full[0], e164: "+15550001", sort_key: "2026-10-01" }],
        error: null
      };
    });
    const outbound = Array.from({ length: 200 }, (_, i) => ({
      id: `o${String(i).padStart(3, "0")}`,
      to_e164: i < 2 ? "+15550001" : `+1666${String(i).padStart(7, "0")}`,
      body: "out",
      created_at: "2026-09-01"
    }));
    vi.mocked(readMovedRows)
      .mockResolvedValueOnce(outbound as never)
      .mockResolvedValueOnce([
        { id: "o-tail", to_e164: "+15550001", body: "older", created_at: "2026-08-01" }
      ] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "lastMessageAt", dir: "desc", cursor: encodeKeysetCursor("", "+0") },
      client as never
    );
    expect(page.rows).toEqual([]);
    expect(inboundCalls).toBe(2);

    client.rpc.mockResolvedValue({
      data: [{ ...full[0], e164: "+15550001", sort_key: "2026-10-01" }],
      error: null
    });
    vi.mocked(readMovedRows).mockResolvedValue([] as never);
    const tied = await listSmsThreadPage(
      BIZ,
      { cursor: encodeKeysetCursor("2026-10-01", "+15550001"), dir: "asc" },
      client as never
    );
    expect(tied.rows).toEqual([]);
    const laterKey = await listSmsThreadPage(
      BIZ,
      { cursor: encodeKeysetCursor("2026-12-01", "+1000"), dir: "desc", limit: 1 },
      client as never
    );
    expect(laterKey.rows).toHaveLength(1);
    const earlierNumber = await listSmsThreadPage(
      BIZ,
      { cursor: encodeKeysetCursor("2026-10-01", "+1000"), dir: "asc", limit: 1 },
      client as never
    );
    expect(earlierNumber.nextCursor).toBeNull();
    client.rpc.mockResolvedValue({
      data: [
        { ...full[0], e164: "+15550001", sort_key: "2026-10-01" },
        { ...full[1], e164: "+15550002", sort_key: "2026-10-01" }
      ],
      error: null
    });
    const paged = await listSmsThreadPage(BIZ, { limit: 1 }, client as never);
    expect(paged.nextCursor).toEqual(expect.any(String));

    client.rpc.mockResolvedValue({ data: { nope: true }, error: null });
    const ignored = await listSmsThreadPage(BIZ, {}, client as never);
    expect(ignored.rows).toEqual([]);

    let safety = 0;
    client.rpc.mockImplementation(async () => {
      safety += 1;
      return { data: full, error: null };
    });
    vi.mocked(readMovedRows).mockResolvedValue([] as never);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client as never);
    const capped = await listSmsThreadPage(BIZ, { limit: 1000, sort: "messageCount", dir: "asc" });
    expect(safety).toBe(1);
    expect(client.rpc).toHaveBeenLastCalledWith(
      "dashboard_sms_threads_page",
      expect.objectContaining({ p_limit: 5000, p_include_outbound: false, p_cursor_id: null })
    );
    expect(capped.rows.length).toBeGreaterThan(0);
  });

  it("stops a newest-first box scan once the page is stable and recounts outbound", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    const inbound = Array.from({ length: 100 }, (_, i) => ({
      e164: `+1555${String(i).padStart(7, "0")}`,
      last_at: i === 0 ? "9" : i === 1 ? "8" : i === 99 ? "2026-09-01" : "2026-10-02",
      message_count: 1,
      preview: "in",
      last_status: "done",
      display_name: "Ada",
      badge_kind: null,
      sort_key: i === 0 ? "9" : i === 1 ? "8" : i === 99 ? "2026-09-01" : "2026-10-02"
    }));
    client.rpc.mockResolvedValue({ data: inbound, error: null });
    const scan = Array.from({ length: 200 }, (_, i) => ({
      id: `o${String(i).padStart(3, "0")}`,
      to_e164: i === 0 ? "+17000000000" : i === 1 ? inbound[0]!.e164 : `+1666${String(i).padStart(7, "0")}`,
      body: "out",
      created_at: i === 0 ? "2026-12-01" : i === 199 ? "2026-08-01" : "2026-10-04"
    }));
    const recountFull = Array.from({ length: 200 }, (_, i) => ({
      id: `c${String(i).padStart(3, "0")}`,
      to_e164: i % 2 === 0 ? inbound[0]!.e164 : "+17000000000",
      created_at: `2026-10-04T00:00:${String(i).padStart(2, "0")}`
    }));
    vi.mocked(readMovedRows)
      .mockResolvedValueOnce(scan as never)
      .mockResolvedValueOnce(recountFull as never)
      .mockResolvedValueOnce([
        { id: "c-tail", to_e164: inbound[0]!.e164, created_at: "2026-10-03" }
      ] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 3, sort: "lastMessageAt", dir: "desc" },
      client as never
    );
    expect(client.rpc).toHaveBeenCalledTimes(2);
    expect(client.rpc).toHaveBeenNthCalledWith(
      2,
      "dashboard_sms_threads_page",
      expect.objectContaining({
        p_e164s: ["+17000000000"],
        p_include_outbound: false,
        p_query: null
      })
    );
    expect(readMovedRows).toHaveBeenCalledTimes(3);
    const counted = page.rows.find((row) => row.e164 === inbound[0]!.e164);
    // Inbound 1, plus 100 of the full recount page and the tail row.
    expect(counted?.message_count).toBe(102);
    expect(counted?.sort_key).toBe(String(102).padStart(12, "0"));
    const outboundOnly = page.rows.find((row) => row.e164 === "+17000000000");
    expect(outboundOnly?.message_count).toBe(100);
    expect(outboundOnly?.sort_key).toBe("2026-12-01");
    const untouched = page.rows.find((row) => row.e164 === inbound[1]!.e164);
    expect(untouched?.message_count).toBe(1);

    client.rpc.mockResolvedValue({ data: [], error: null });
    vi.mocked(readMovedRows)
      .mockResolvedValueOnce(scan as never)
      .mockResolvedValueOnce([] as never);
    await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "messageCount", dir: "asc" },
      client as never
    );

    vi.mocked(readMovedRows)
      .mockResolvedValueOnce(scan as never)
      .mockResolvedValueOnce([] as never);
    const hidden = await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "lastMessageAt", dir: "desc", query: "zzzz-no-match" },
      client as never
    );
    expect(hidden.rows).toEqual([]);
    expect(readMovedRows).toHaveBeenCalledTimes(7);
  });

  it("keeps scanning older outbound rows when a search can match a name", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Zelda" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({ data: [], error: null });
    const recent = Array.from({ length: 200 }, (_, i) => ({
      id: `n${String(i).padStart(3, "0")}`,
      to_e164: `+1666${String(i).padStart(7, "0")}`,
      body: "hello",
      created_at: i === 199 ? "2026-08-01" : "2026-10-04"
    }));
    vi.mocked(readMovedRows)
      .mockResolvedValueOnce(recent as never)
      .mockResolvedValueOnce([
        {
          id: "old-1",
          to_e164: "+15551110000",
          body: "status update",
          created_at: "2026-01-01"
        }
      ] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 5, sort: "lastMessageAt", dir: "desc", query: "zelda" },
      client as never
    );
    expect(page.rows.map((row) => row.e164)).toContain("+15551110000");
    expect(readMovedRows).toHaveBeenCalledTimes(2);
  });

  it("adds inbound messages the early scan never reached", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    const inbound = Array.from({ length: 100 }, (_, i) => ({
      e164: `+1555${String(i).padStart(7, "0")}`,
      last_at: i === 99 ? "2026-09-01" : "2026-10-02",
      message_count: 1,
      preview: "in",
      last_status: "done",
      display_name: "Ada",
      badge_kind: null,
      sort_key: i === 99 ? "2026-09-01" : "2026-10-02"
    }));
    const missed = "+19999999999";
    client.rpc.mockImplementation(async (_name?: string, args?: unknown) => {
      const e164s = (args as { p_e164s?: string[] | null } | undefined)?.p_e164s;
      if (e164s?.includes(missed)) {
        return {
          data: [
            {
              e164: missed,
              last_at: "2026-01-01",
              message_count: 4,
              preview: "old",
              last_status: "done",
              display_name: missed,
              badge_kind: null,
              sort_key: "2026-01-01"
            }
          ],
          error: null
        };
      }
      return { data: inbound, error: null };
    });
    vi.mocked(readMovedRows).mockResolvedValueOnce([
      { id: "only", to_e164: missed, body: "new", created_at: "9" }
    ] as never);
    const found = await listSmsThreadPage(
      BIZ,
      { limit: 2, sort: "lastMessageAt", dir: "desc" },
      client as never
    );
    expect(found.rows[0]?.e164).toBe(missed);
    expect(found.rows[0]?.message_count).toBe(5);
    expect(found.rows[0]?.sort_key).toBe(String(5).padStart(12, "0"));
    expect(found.rows[1]?.message_count).toBe(1);

    client.rpc.mockImplementation(async (_name?: string, args?: unknown) => {
      const e164s = (args as { p_e164s?: string[] | null } | undefined)?.p_e164s;
      if (e164s?.includes(missed)) return { data: [], error: null };
      return { data: inbound, error: null };
    });
    vi.mocked(readMovedRows).mockResolvedValueOnce([
      { id: "dated", to_e164: missed, body: "new", created_at: "2026-12-01" }
    ] as never);
    const absent = await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "lastMessageAt", dir: "desc" },
      client as never
    );
    expect(absent.rows[0]?.e164).toBe(missed);
    expect(absent.rows[0]?.message_count).toBe(1);
    expect(absent.rows[0]?.sort_key).toBe("2026-12-01");
  });

  it("does not recount outbound when a search matches nothing", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({ data: [], error: null });
    const scan = Array.from({ length: 200 }, (_, i) => ({
      id: `s${String(i).padStart(3, "0")}`,
      to_e164: `+1666${String(i).padStart(7, "0")}`,
      body: "hello",
      created_at: "2026-10-04"
    }));
    vi.mocked(readMovedRows).mockResolvedValue(scan as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "lastMessageAt", dir: "desc", query: "zzzz-no-match" },
      client as never
    );
    expect(page.rows).toEqual([]);
    expect(readMovedRows).toHaveBeenCalledTimes(1000);
  });

  it("reads a name sort's inbound groups in one aggregation", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    const groups = Array.from({ length: 5000 }, (_, i) => ({
      e164: `+1${String(i).padStart(10, "0")}`,
      last_at: "2026-10-01",
      message_count: 1,
      preview: "in",
      last_status: "done",
      display_name: "Ada",
      badge_kind: null,
      sort_key: "2026-10-01"
    }));
    client.rpc.mockResolvedValue({ data: groups, error: null });
    vi.mocked(readMovedRows).mockResolvedValue([] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 1, sort: "name", dir: "asc" },
      client as never
    );
    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(client.rpc).toHaveBeenCalledWith(
      "dashboard_sms_threads_page",
      expect.objectContaining({ p_limit: 5000, p_include_outbound: false, p_cursor_id: null })
    );
    expect(page.rows).toHaveLength(1);
  });

  it("stops a newest-first inbound scan after 1000 tied pages", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    const tied = Array.from({ length: 100 }, (_, i) => ({
      e164: `+1555${String(i).padStart(7, "0")}`,
      last_at: "2026-10-01",
      message_count: 1,
      preview: "in",
      last_status: "done",
      display_name: "Ada",
      badge_kind: null,
      sort_key: "2026-10-01"
    }));
    let safety = 0;
    client.rpc.mockImplementation(async () => {
      safety += 1;
      return { data: tied, error: null };
    });
    vi.mocked(readMovedRows).mockResolvedValue([] as never);
    const page = await listSmsThreadPage(
      BIZ,
      { limit: 100, sort: "lastMessageAt", dir: "desc" },
      client as never
    );
    expect(safety).toBe(1000);
    expect(page.rows.length).toBeGreaterThan(0);
  });
});

describe("loadContactDirectoryPage", () => {
  const contact = {
    id: "c1",
    customer_e164: "+15551110000",
    type: "customer",
    display_name: "Stored",
    last_channel: "sms",
    pinned_md: " note ",
    summary_md: "sum",
    total_interaction_count: 3,
    last_interaction_at: "2026-10-01",
    tags: ["Hot"],
    owner_employee_id: null,
    created_at: "2026-09-01",
    updated_at: "2026-10-01",
    sort_key: "2026-10-01"
  };

  it("returns a page plus segment counts and tags", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockImplementation(async (name?: string) => {
      if (name === "dashboard_contact_tags") return { data: ["Hot"], error: null };
      return { data: { rows: [contact, { ...contact, id: "c2", sort_key: "2026-09-01" }] }, error: null };
    });
    const page = await loadContactDirectoryPage(
      BIZ,
      {
        limit: 1,
        includeCounts: true,
        segments: [{ id: "seg-1", filters: { neverContacted: true } } as never],
        search: "Amy",
        tag: "Hot"
      },
      client as never
    );
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(page.segmentCounts).toEqual({ "seg-1": 0 });
    expect(page.tags).toEqual(["Hot"]);
    expect(page.rows[0]?.pinned).toBe(true);
  });

  it("returns an empty page when the two owner filters disagree", async () => {
    const client = db({});
    const page = await loadContactDirectoryPage(
      BIZ,
      {
        ownerEmployeeId: "emp-1",
        segment: { ownerEmployeeId: "emp-2" }
      },
      client as never
    );
    expect(page.rows).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("throws when the directory function or the tag list fails", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({ data: null, error: { message: "dir down" } });
    await expect(loadContactDirectoryPage(BIZ, {}, client as never)).rejects.toThrow(/dir down/);
    client.rpc.mockImplementation(async (name?: string) => {
      if (name === "dashboard_contact_tags") return { data: null, error: { message: "tags down" } };
      return { data: { rows: [] }, error: null };
    });
    await expect(
      loadContactDirectoryPage(BIZ, { includeCounts: true, segments: [] }, client as never)
    ).rejects.toThrow(/tags down/);
  });

  it("skips counts on a later page", async () => {
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: { data: [], error: null }
    });
    client.rpc.mockResolvedValue({ data: { rows: [] }, error: null });
    const page = await loadContactDirectoryPage(
      BIZ,
      { cursor: encodeKeysetCursor("2026-10-01", "c1"), includeCounts: true },
      client as never
    );
    expect(page.segmentCounts).toBeNull();
    expect(page.tags).toEqual([]);
  });

  it("uses the default client, clamps the page, and falls back when names or the roster fail", async () => {
    vi.mocked(listTeamMembers).mockRejectedValueOnce(new Error("roster"));
    vi.mocked(resolveContactNames).mockResolvedValueOnce(
      new Map([["+15551110000", { name: "Amy", kind: "owner" }]]) as never
    );
    const bare = {
      ...contact,
      id: "bare",
      customer_e164: "+15552220000",
      display_name: null,
      tags: null,
      pinned_md: null,
      sort_key: undefined
    };
    const client = db({
      businesses: { data: { owner_name: "Amy" }, error: null },
      ai_flow_team_members: {
        data: [
          { phone_e164: "+15552220000", name: "Sam" },
          { phone_e164: null, name: null }
        ],
        error: null
      }
    });
    client.rpc.mockImplementation(async (name?: string) => {
      if (name === "dashboard_contact_tags") return { data: { nope: true }, error: null };
      return { data: { rows: [contact, bare] }, error: null };
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client as never);
    const page = await loadContactDirectoryPage(BIZ, {
      sort: "name",
      dir: "asc",
      limit: 500,
      includeCounts: true
    });
    expect(page.rows.map((row) => row.type)).toContain("owner");
    expect(page.rows.find((row) => row.e164 === "+15552220000")?.tags).toEqual([]);
    expect(page.tags).toEqual([]);

    client.rpc.mockResolvedValue({
      data: {
        rows: [
          { ...contact, sort_key: undefined },
          { ...contact, id: "c2", sort_key: "2026-09-01" }
        ]
      },
      error: null
    });
    const missingKey = await loadContactDirectoryPage(BIZ, { limit: 1, sort: "nope" }, client as never);
    expect(missingKey.nextCursor).toBe("|c1");

    vi.mocked(resolveContactNames).mockRejectedValueOnce(new Error("names"));
    client.rpc.mockResolvedValue({ data: null, error: null });
    const empty = await loadContactDirectoryPage(BIZ, { limit: 0 }, client as never);
    expect(empty.rows).toEqual([]);
  });
});

describe("listDashboardResourcePage", () => {
  it("pages a central table with search, a cursor, and an extra equality", async () => {
    const client = db({});
    const rows = Array.from({ length: 2 }, (_, i) => ({
      id: `n${i}`,
      created_at: `2026-10-0${2 - i}`
    }));
    client.from.mockReturnValue(chain({ data: rows, error: null }));
    const page = await listDashboardResourcePage(
      BIZ,
      "notifications",
      {
        limit: 1,
        cursor: encodeKeysetCursor("2026-10-03", "n9"),
        query: "urgent",
        equals: { status: "sent" },
        dir: "asc"
      },
      client as never
    );
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toBe(encodeKeysetCursor("2026-10-02", "n0"));
  });

  it("reads a purged table from the box and a soonest-first booking page", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows).mockResolvedValue([
      { id: "s1", send_at: "2026-10-04T00:00:00.000Z" }
    ] as never);
    const client = db({});
    const sms = await listDashboardResourcePage(
      BIZ,
      "scheduled-sms",
      { query: "hello", cursor: encodeKeysetCursor("2026-10-05", "s9") },
      client as never
    );
    expect(sms.rows).toHaveLength(1);
    expect(sms.nextCursor).toBeNull();
    expect(readMovedRows).toHaveBeenCalled();

    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    client.from.mockReturnValue(
      chain({ data: [{ id: "b1", start_at: "2026-11-01" }], error: null })
    );
    const bookings = await listDashboardResourcePage(BIZ, "bookings", {}, client as never);
    expect(bookings.rows[0]?.id).toBe("b1");
  });

  it("throws when the table read fails and opens its own client", async () => {
    const client = db({});
    client.from.mockReturnValue(chain({ data: null, error: { message: "list down" } }));
    await expect(listDashboardResourcePage(BIZ, "todos", {}, client as never)).rejects.toThrow(
      /list down/
    );
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client as never);
    client.from.mockReturnValue(chain({ data: [], error: null }));
    const page = await listDashboardResourcePage(BIZ, "deals", { dir: "desc" });
    expect(page.rows).toEqual([]);
  });

  it("filters a purged notifications page and a central row with no timestamp", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows)
      .mockResolvedValueOnce([
        { id: "n1", created_at: "2026-10-02T00:00:00.000Z" },
        { id: "n2", created_at: "2026-10-01T00:00:00.000Z" }
      ] as never)
      .mockResolvedValueOnce([
        { id: "n3", created_at: null },
        { id: "n4", created_at: "2026-10-01T00:00:00.000Z" }
      ] as never)
      .mockResolvedValueOnce([] as never);
    const client = db({});
    const dated = await listDashboardResourcePage(
      BIZ,
      "notifications",
      {
        limit: 1,
        dir: "asc",
        query: "urgent",
        equals: { status: "sent" },
        cursor: encodeKeysetCursor("2026-10-03", "n0")
      },
      client as never
    );
    expect(dated.nextCursor).toContain("n1");
    const undated = await listDashboardResourcePage(
      BIZ,
      "notifications",
      { limit: 1 },
      client as never
    );
    expect(undated.nextCursor).toBe("|n3");
    const quiet = await listDashboardResourcePage(
      BIZ,
      "scheduled-sms",
      { dir: "desc", cursor: encodeKeysetCursor("2026-10-09", "s0") },
      client as never
    );
    expect(quiet.rows).toEqual([]);

    client.from.mockReturnValue(chain({ data: null, error: null }));
    vi.mocked(isVpsReadMode).mockResolvedValue(false);
    const missing = await listDashboardResourcePage(BIZ, "todos", { limit: 1 }, client as never);
    expect(missing.rows).toEqual([]);
    client.from.mockReturnValue(
      chain({
        data: [
          { id: "t1", created_at: null },
          { id: "t2", created_at: "2026-01-02" }
        ],
        error: null
      })
    );
    const central = await listDashboardResourcePage(BIZ, "todos", { limit: 1 }, client as never);
    expect(central.nextCursor).toBe("|t1");
    client.from.mockReturnValue(
      chain({
        data: [
          { id: "t3", created_at: "2026-01-03" },
          { id: "t4", created_at: "2026-01-01" }
        ],
        error: null
      })
    );
    const stamped = await listDashboardResourcePage(BIZ, "notes", { limit: 1 }, client as never);
    expect(stamped.nextCursor).toContain("t3");
  });
});
