import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  conflictSignature,
  findMatchingConflict,
  getConflictById,
  insertConflict,
  listConflicts,
  listOpenConflicts,
  listResolvedConflicts,
  markConflictAlerted,
  markConflictResolved,
  reopenConflict,
  type KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { DetectedConflict } from "@/lib/knowledge-contradictions/detect";

type Row = Record<string, unknown>;

/** Minimal in-memory PostgREST stand-in for the store's chains. */
class FakeQuery {
  private op: "select" | "insert" | "update" | null = null;
  private insertRow: Row | null = null;
  private updatePatch: Row | null = null;
  private filters: Array<(row: Row) => boolean> = [];
  private orderCols: Array<{ col: string; ascending: boolean }> = [];
  private fail: Error | null = null;
  private nullData = false;

  constructor(private store: Row[]) {}

  failNext(error: Error): this {
    this.fail = error;
    return this;
  }

  nullDataNext(): this {
    this.nullData = true;
    return this;
  }

  select(): this {
    return this;
  }

  insert(row: Row): this {
    this.op = "insert";
    this.insertRow = row;
    return this;
  }

  update(patch: Row): this {
    this.op = "update";
    this.updatePatch = patch;
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push((row) => values.includes(row[col]));
    return this;
  }

  order(col: string, opts: { ascending: boolean }): this {
    this.orderCols.push({ col, ascending: opts.ascending });
    return this;
  }

  private matched(): Row[] {
    let out = this.store.filter((row) => this.filters.every((f) => f(row)));
    for (const { col, ascending } of [...this.orderCols].reverse()) {
      out = [...out].sort((a, b) => {
        const av = String(a[col] ?? "");
        const bv = String(b[col] ?? "");
        return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    return out;
  }

  private async execute(): Promise<{ data: Row[] | Row | null; error: Error | null }> {
    if (this.fail) return { data: null, error: this.fail };
    if (this.nullData) return { data: null, error: null };
    if (this.op === "insert" && this.insertRow) {
      const row: Row = {
        id: `id-${this.store.length + 1}`,
        ...this.insertRow,
        detected_at: "2026-11-20T15:00:00Z",
        resolved_at: null,
        resolved_by: null,
        resolution: null,
        alerted_at: null,
        created_at: "2026-11-20T15:00:00Z",
        updated_at: "2026-11-20T15:00:00Z"
      };
      this.store.push(row);
      return { data: row, error: null };
    }
    if (this.op === "update" && this.updatePatch) {
      const matched = this.matched();
      for (const row of matched) Object.assign(row, this.updatePatch);
      return { data: matched, error: null };
    }
    return { data: this.matched(), error: null };
  }

  async single(): Promise<{ data: Row | null; error: Error | null }> {
    const res = await this.execute();
    const data = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
    return { data, error: res.error };
  }

  async maybeSingle(): Promise<{ data: Row | null; error: Error | null }> {
    return this.single();
  }

  then<TResult1 = { data: Row[] | Row | null; error: Error | null }, TResult2 = never>(
    onFulfilled?: ((value: { data: Row[] | Row | null; error: Error | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onFulfilled, onRejected);
  }
}

class FakeDb {
  readonly rows: Row[] = [];
  failNext: Error | null = null;
  nullDataNext = false;

  from(): FakeQuery {
    const query = new FakeQuery(this.rows);
    if (this.failNext) {
      query.failNext(this.failNext);
      this.failNext = null;
    }
    if (this.nullDataNext) {
      query.nullDataNext();
      this.nullDataNext = false;
    }
    return query;
  }
}

const BIZ = "biz-1";

function detected(): DetectedConflict {
  return {
    factKey: "price",
    factLabel: "price",
    kind: "price",
    values: [
      {
        displayValue: "$100/week",
        displayValues: ["$100/week"],
        normalized: (100 * 52) / 12,
        locations: [
          { source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }
        ]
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
    ]
  };
}

describe("knowledge-contradiction store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("inserts a detected conflict as an open row", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(row.status).toBe("open");
    expect(row.business_id).toBe(BIZ);
    expect(row.fact_key).toBe("price");
    expect(db.rows).toHaveLength(1);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("reads the service client when no client is injected", async () => {
    const db = new FakeDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const inserted = await insertConflict(BIZ, detected());
    expect(inserted.status).toBe("open");
    expect(await listOpenConflicts(BIZ)).toHaveLength(1);
    expect(await listConflicts(BIZ, {})).toHaveLength(1);
    expect(await getConflictById(BIZ, inserted.id)).not.toBeNull();
    expect(await findMatchingConflict(BIZ, detected())).not.toBeNull();
    await markConflictAlerted(inserted.id);
    const resolved = await markConflictResolved(inserted.id, {
      confirmedValue: "$200/week",
      confirmedBy: "owner-1",
      edits: [],
      resolvedAt: "2026-11-20T16:00:00Z"
    });
    expect(resolved.status).toBe("resolved");
    expect(await listResolvedConflicts(BIZ)).toHaveLength(1);
    const reopened = await reopenConflict(inserted.id);
    expect(reopened.status).toBe("open");
    expect(vi.mocked(createSupabaseServiceClient).mock.calls.length).toBeGreaterThan(0);
  });

  it("treats a null data page as an empty list", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    db.nullDataNext = true;
    expect(await listOpenConflicts(BIZ, db as never)).toEqual([]);
    db.nullDataNext = true;
    expect(await listConflicts(BIZ, {}, db as never)).toEqual([]);
    db.nullDataNext = true;
    expect(await findMatchingConflict(BIZ, detected(), db as never)).toBeNull();
    db.nullDataNext = true;
    expect(await listResolvedConflicts(BIZ, db as never)).toEqual([]);
  });

  it("lists only resolved conflicts, newest first", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    const resolved = await insertConflict(BIZ, { ...detected(), factKey: "hours", kind: "hours" }, db as never);
    await markConflictResolved(
      resolved.id,
      { confirmedValue: "9am-5pm", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const rows = await listResolvedConflicts(BIZ, db as never);
    expect(rows.map((r) => r.fact_key)).toEqual(["hours"]);
    expect(rows[0]?.resolution?.confirmedValue).toBe("9am-5pm");
  });

  it("throws a readable error when the resolved list read fails", async () => {
    const db = new FakeDb();
    db.failNext = new Error("db down");
    await expect(listResolvedConflicts(BIZ, db as never)).rejects.toThrow(
      "listResolvedConflicts: db down"
    );
  });

  it("lists only open conflicts, oldest first", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    const resolved = await insertConflict(BIZ, { ...detected(), factKey: "hours", kind: "hours" }, db as never);
    await markConflictResolved(
      resolved.id,
      { confirmedValue: "9am-5pm", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const open = await listOpenConflicts(BIZ, db as never);
    expect(open.map((r) => r.fact_key)).toEqual(["price"]);
    const all = await listConflicts(BIZ, {}, db as never);
    expect(all).toHaveLength(2);
    const onlyResolved = await listConflicts(BIZ, { status: "resolved" }, db as never);
    expect(onlyResolved.map((r) => r.fact_key)).toEqual(["hours"]);
  });

  it("finds a conflict by id within the tenant, and null otherwise", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect((await getConflictById(BIZ, row.id, db as never))?.id).toBe(row.id);
    expect(await getConflictById(BIZ, "missing", db as never)).toBeNull();
    expect(await getConflictById("other-biz", row.id, db as never)).toBeNull();
  });

  it("matches an open conflict with the same value signature", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    const match = await findMatchingConflict(BIZ, detected(), db as never);
    expect(match?.id).toBe(row.id);
  });

  it("matches a resolved conflict with the same signature, so it is never re-asked", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const match = await findMatchingConflict(BIZ, detected(), db as never);
    expect(match?.id).toBe(row.id);
    expect(match?.status).toBe("resolved");
  });

  it("does not match when the values changed", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    const changed = detected();
    changed.values[1] = {
      displayValue: "$300/week",
      displayValues: ["$300/week"],
      normalized: (300 * 52) / 12,
      locations: changed.values[1]?.locations ?? []
    };
    expect(await findMatchingConflict(BIZ, changed, db as never)).toBeNull();
  });

  it("stamps alerted_at, resolves with the record, and re-opens on undo", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    await markConflictAlerted(row.id, db as never);
    const alerted = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(alerted.alerted_at).not.toBeNull();
    const resolved = await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    expect(resolved.status).toBe("resolved");
    expect(resolved.resolved_by).toBe("owner-1");
    const reopened = await reopenConflict(row.id, db as never);
    expect(reopened.status).toBe("open");
    expect(reopened.resolved_at).toBeNull();
    expect(reopened.resolution).toBeNull();
  });

  it("builds the same signature for the same values in any order", () => {
    const values = detected().values;
    expect(conflictSignature("price", values)).toBe(
      conflictSignature("price", [...values].reverse())
    );
    expect(conflictSignature("price", values)).not.toBe(conflictSignature("hours", values));
  });

  it("throws a readable error when every query fails", async () => {
    const db = new FakeDb();
    const failing = new Error("boom");
    db.failNext = failing;
    await expect(listOpenConflicts(BIZ, db as never)).rejects.toThrow("listOpenConflicts: boom");
    db.failNext = failing;
    await expect(listConflicts(BIZ, {}, db as never)).rejects.toThrow("listConflicts: boom");
    db.failNext = failing;
    await expect(getConflictById(BIZ, "x", db as never)).rejects.toThrow("getConflictById: boom");
    db.failNext = failing;
    await expect(findMatchingConflict(BIZ, detected(), db as never)).rejects.toThrow(
      "findMatchingConflict: boom"
    );
    db.failNext = failing;
    await expect(insertConflict(BIZ, detected(), db as never)).rejects.toThrow("insertConflict: boom");
    db.failNext = failing;
    await expect(markConflictAlerted("x", db as never)).rejects.toThrow("markConflictAlerted: boom");
    db.failNext = failing;
    await expect(
      markConflictResolved(
        "x",
        { confirmedValue: "$200/week", confirmedBy: "o", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
        db as never
      )
    ).rejects.toThrow("markConflictResolved: boom");
    db.failNext = failing;
    await expect(reopenConflict("x", db as never)).rejects.toThrow("reopenConflict: boom");
  });
});
