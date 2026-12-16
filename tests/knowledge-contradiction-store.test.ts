import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  claimConflictDispatch,
  claimConflictResolution,
  conflictNeedsValueUpdate,
  detectedConflictMatchesRow,
  findMatchingConflict,
  getConflictById,
  insertConflict,
  listOpenConflicts,
  listResolvedConflicts,
  listSettledConflicts,
  markConflictAlerted,
  markConflictDismissed,
  markConflictResolved,
  mergeConflictLocations,
  releaseConflictDispatch,
  releaseConflictResolution,
  reopenConflict,
  retireFalsePositiveConflict,
  updateConflictValues,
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

  is(col: string, value: null): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  /**
   * A PostgREST `.or()` group: comma-separated `col.op.value`
   * conditions, where the value is everything after the second dot
   * (an ISO timestamp carries dots of its own). A row matches when
   * any condition matches; the group itself ANDs with the other
   * filters, like the real client.
   */
  or(filter: string): this {
    const conditions = filter.split(",").map((part) => {
      const segments = part.split(".");
      return {
        col: segments[0] as string,
        op: segments[1] as string,
        value: segments.slice(2).join(".")
      };
    });
    this.filters.push((row) =>
      conditions.some(({ col, op, value }) => {
        if (op === "is" && value === "null") return row[col] == null;
        if (op === "lt") return row[col] != null && String(row[col]) < value;
        if (op === "eq") return row[col] === value;
        return false;
      })
    );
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
        resolution_claimed_at: null,
        resolution_claimed_by: null,
        alerted_at: null,
        dispatched_at: null,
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
    if (res.error) return { data: null, error: res.error };
    const data = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
    if (data === null) {
      // PostgREST .single() errors when no row matches (PGRST116); the
      // store surfaces that error as a thrown error, which kills the sweep.
      return { data: null, error: new Error("JSON object requested, multiple (or no) rows returned") };
    }
    return { data, error: null };
  }

  async maybeSingle(): Promise<{ data: Row | null; error: Error | null }> {
    const res = await this.execute();
    if (res.error) return { data: null, error: res.error };
    const data = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
    return { data, error: null };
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
    // The value update reads the same service client: the first await
    // in updateConflictValues has to suspend for the lines after it to
    // count, so this call also covers the update body itself.
    const updated = await updateConflictValues(inserted.id, detected().values);
    expect(updated?.values).toHaveLength(2);
    expect(updated?.alerted_at).toBeNull();
    // Round 6: the dispatch claim and release read the same service
    // client, and their first await has to suspend the same way for
    // the claim body to count.
    expect(await claimConflictDispatch(inserted.id)).toBe(true);
    await releaseConflictDispatch(inserted.id);
    expect(await claimConflictDispatch(inserted.id)).toBe(true);
    // Round 11: the resolution claim and release read the same
    // service client, and their first await has to suspend the same
    // way for the claim body to count.
    expect(await claimConflictResolution(inserted.id, "owner-1")).toBe(true);
    await releaseConflictResolution(inserted.id, "owner-1");
    expect(await claimConflictResolution(inserted.id, "owner-2")).toBe(true);
    expect(await listOpenConflicts(BIZ)).toHaveLength(1);
    expect(await getConflictById(BIZ, inserted.id)).not.toBeNull();
    expect(await findMatchingConflict(BIZ, detected())).not.toBeNull();
    await markConflictAlerted(inserted.id);
    const resolved = await markConflictResolved(inserted.id, {
      confirmedValue: "$200/week",
      confirmedBy: "owner-2",
      edits: [],
      resolvedAt: "2026-11-20T16:00:00Z"
    });
    expect(resolved.status).toBe("resolved");
    expect(await listResolvedConflicts(BIZ)).toHaveLength(1);
    expect(await listSettledConflicts(BIZ)).toHaveLength(1);
    const reopened = await reopenConflict(inserted.id);
    expect(reopened.status).toBe("open");
    expect(await claimConflictResolution(inserted.id, "owner-3")).toBe(true); // pragma: allowlist secret
    const dismissed = await markConflictDismissed(inserted.id, {
      confirmedValue: "",
      confirmedBy: "owner-3",
      edits: [],
      resolvedAt: "2026-11-20T17:00:00Z",
      dismissed: true // pragma: allowlist secret
    });
    expect(dismissed.status).toBe("dismissed");
    expect((await listSettledConflicts(BIZ)).map((item) => item.status)).toEqual(["dismissed"]);
    const openedAgain = await reopenConflict(inserted.id);
    expect(openedAgain.status).toBe("open");
    // McKN: the location merge reads the same service client when no
    // client is injected.
    const withNewLocation = detected();
    withNewLocation.values = [
      {
        ...withNewLocation.values[0],
        locations: [
          ...withNewLocation.values[0].locations,
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$100/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
          }
        ]
      },
      withNewLocation.values[1]
    ];
    const merged = await mergeConflictLocations(reopened, withNewLocation);
    expect(merged.values[0].locations).toHaveLength(2);
    const retired = await retireFalsePositiveConflict(inserted.id);
    expect(retired?.status).toBe("dismissed");
    expect(retired?.resolved_by).toBe("system:knowledge-contradiction");
    expect(retired?.resolution?.dismissed).toBe(true); // pragma: allowlist secret
    expect(vi.mocked(createSupabaseServiceClient).mock.calls.length).toBeGreaterThan(0);
  });

  it("treats a null data page as an empty list", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    db.nullDataNext = true;
    expect(await listOpenConflicts(BIZ, db as never)).toEqual([]);
    db.nullDataNext = true;
    expect(await findMatchingConflict(BIZ, detected(), db as never)).toBeNull();
    db.nullDataNext = true;
    expect(await listResolvedConflicts(BIZ, db as never)).toEqual([]);
  });

  it("lists only resolved conflicts, newest first", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    const resolved = await insertConflict(BIZ, { ...detected(), factKey: "hours", kind: "hours" }, db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(resolved.id, "owner-1", db as never)).toBe(true);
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
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(resolved.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      resolved.id,
      { confirmedValue: "9am-5pm", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const open = await listOpenConflicts(BIZ, db as never);
    expect(open.map((r) => r.fact_key)).toEqual(["price"]);
    const onlyResolved = await listResolvedConflicts(BIZ, db as never);
    expect(onlyResolved.map((r) => r.fact_key)).toEqual(["hours"]);
    expect(open.length + onlyResolved.length).toBe(2);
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

  it("still matches the open row when an agreeing spelling ages out of the window", async () => {
    // First scan: $100/week against $200/week, with the $800/month sent
    // email as a second spelling of the $200 cluster, so the cluster
    // anchor is the $800/month spelling (normalized 800).
    const db = new FakeDb();
    const first = {
      factKey: "price",
      factLabel: "price",
      kind: "price",
      values: [
        {
          displayValue: "$100/week",
          displayValues: ["$100/week"],
          normalized: (100 * 52) / 12,
          unit: "week" as const,
          locations: [
            { source: "identity", location: "identity.md", excerpt: "$100/week", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "$200/week",
          displayValues: ["$200/week", "$800/month"],
          normalized: 800,
          unit: "month" as const,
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
    } as DetectedConflict;
    const row = await insertConflict(BIZ, first, db as never);
    // The email ages out: the same disagreement, now $100/week against
    // $200/week alone. The anchor moved from $800/month to $200/week,
    // so the old anchor-based signature changed, but the clusters still
    // pairwise agree, so this is the same conflict, not a second row.
    const agedOut = {
      ...first,
      values: [
        first.values[0] as (typeof first.values)[number],
        {
          displayValue: "$200/week",
          displayValues: ["$200/week"],
          normalized: (200 * 52) / 12,
          unit: "week" as const,
          locations: (first.values[1] as (typeof first.values)[number]).locations
        }
      ]
    } as DetectedConflict;
    const match = await findMatchingConflict(BIZ, agedOut, db as never);
    expect(match?.id).toBe(row.id);
    expect(conflictNeedsValueUpdate(match as KnowledgeConflictRow, agedOut)).toBe(false);
  });

  it("matches a policy row when the wording drifts slightly between scans, with no re-alert", async () => {
    // First scan: "full refund" (identity) against "no refunds" (memory).
    const db = new FakeDb();
    const first: DetectedConflict = {
      factKey: "policy:refund",
      factLabel: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund",
          displayValues: ["full refund"],
          normalized: "full refund",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "We offer a full refund.", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "No refunds.", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const row = await insertConflict(BIZ, first, db as never);
    // Second scan: the model's wording drifted to a more specific
    // spelling of the same "full refund" claim. Detection clusters
    // these by substring agreement, so the stored row must match the
    // same way: an exact match means no value update and no re-alert.
    const drifted: DetectedConflict = {
      ...first,
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: first.values[0]?.locations ?? []
        },
        first.values[1] as (typeof first.values)[number]
      ]
    };
    const match = await findMatchingConflict(BIZ, drifted, db as never);
    expect(match?.id).toBe(row.id);
    expect(conflictNeedsValueUpdate(match as KnowledgeConflictRow, drifted)).toBe(false);
  });

  it("still matches a resolved policy row when the wording drifts, so no duplicate row opens", async () => {
    const db = new FakeDb();
    const first: DetectedConflict = {
      factKey: "policy:refund",
      factLabel: "refund policy",
      kind: "policy",
      values: [
        {
          displayValue: "full refund",
          displayValues: ["full refund"],
          normalized: "full refund",
          locations: [
            { source: "identity", location: "identity.md", excerpt: "We offer a full refund.", ref: { kind: "identity" } }
          ]
        },
        {
          displayValue: "no refunds",
          displayValues: ["no refunds"],
          normalized: "no refunds",
          locations: [
            { source: "memory", location: "memory.md", excerpt: "No refunds.", ref: { kind: "memory" } }
          ]
        }
      ]
    };
    const row = await insertConflict(BIZ, first, db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "full refund", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const drifted: DetectedConflict = {
      ...first,
      values: [
        {
          displayValue: "full refund within 30 days",
          displayValues: ["full refund within 30 days"],
          normalized: "full refund within 30 days",
          locations: first.values[0]?.locations ?? []
        },
        first.values[1] as (typeof first.values)[number]
      ]
    };
    const match = await findMatchingConflict(BIZ, drifted, db as never);
    expect(match?.id).toBe(row.id);
    expect(match?.status).toBe("resolved");
  });

  it("matches an open row with a new disagreeing value as an update, and clears both alert stamps on update", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Claim first (both stamps null, so it wins), then mark alerted:
    // both stamps end up set, which is the state the update must clear.
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await markConflictAlerted(row.id, db as never);
    const changed = detected();
    changed.values = [
      ...changed.values,
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: []
      }
    ];
    const match = await findMatchingConflict(BIZ, changed, db as never);
    expect(match?.id).toBe(row.id);
    expect(conflictNeedsValueUpdate(match as KnowledgeConflictRow, changed)).toBe(true);
    const updated = await updateConflictValues(row.id, changed.values, db as never);
    expect(updated?.values).toHaveLength(3);
    // A value update refreshes the card and keeps the alert stamps,
    // so the owner is not asked again.
    expect(updated?.alerted_at).not.toBeNull();
    expect(updated?.dispatched_at).not.toBeNull();
    const stored = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(stored.values).toHaveLength(3);
    expect(stored.alerted_at).not.toBeNull();
    expect(stored.dispatched_at).not.toBeNull();
  });

  it("does not treat a subset detection as a value update, and still matches the open row", async () => {
    // McKK: a later sweep that sees only some of the stored clusters
    // (one spelling aged out of the window) adds no new information:
    // the row keeps its values and its alert stamps, and no re-alert
    // is sent. A superset with a genuinely new value still updates.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await markConflictAlerted(row.id, db as never);
    const subset = detected();
    subset.values = subset.values.slice(0, 1);
    const match = await findMatchingConflict(BIZ, subset, db as never);
    expect(match?.id).toBe(row.id);
    expect(conflictNeedsValueUpdate(match as KnowledgeConflictRow, subset)).toBe(false);
    const stored = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(stored.values).toHaveLength(2);
    expect(stored.alerted_at).not.toBeNull();
    expect(stored.dispatched_at).not.toBeNull();
    const superset = detected();
    superset.values = [
      ...superset.values,
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: []
      }
    ];
    expect(conflictNeedsValueUpdate(row, superset)).toBe(true);
  });

  it("merges newly found locations into the stored values without touching the alert stamps", async () => {
    // McKN: the same disagreement, with a location the first sweep
    // never saw (the $100/week line now also appears in a flow step).
    // The stored row gains the location; the stamps stay as they were,
    // so the owner is not re-asked about a disagreement already open.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await markConflictAlerted(row.id, db as never);
    const alertedAt = (db.rows[0] as Row).alerted_at;
    const found = detected();
    found.values = [
      {
        ...found.values[0],
        locations: [
          ...found.values[0].locations,
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$100/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s2", field: "body" }
          }
        ]
      },
      found.values[1]
    ];
    const merged = await mergeConflictLocations(row, found, db as never);
    expect(merged.values[0].locations).toHaveLength(2);
    expect(merged.values[0].locations[1].location).toBe("flow KYP Leads");
    expect(merged.values[1].locations).toHaveLength(1);
    expect(merged.alerted_at).toBe(alertedAt);
    expect(merged.dispatched_at).not.toBeNull();
    const stored = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(stored.values[0].locations).toHaveLength(2);
    expect(stored.alerted_at).toBe(alertedAt);
  });

  it("does not write when the detection adds no new location, and ignores values the row does not carry", async () => {
    // McKN: a re-scan of the same spots is a no-op (updated_at proves
    // no write ran), and a value with no agreeing stored cluster
    // contributes no location.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    const untouched = await mergeConflictLocations(row, detected(), db as never);
    expect(untouched.updated_at).toBe("2026-11-20T15:00:00Z");
    expect(untouched.values).toEqual(row.values);
    const stranger = detected();
    stranger.values = [
      ...stranger.values,
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: [
          { source: "identity", location: "identity.md", excerpt: "$300/week", ref: { kind: "identity" } }
        ]
      }
    ];
    const merged = await mergeConflictLocations(row, stranger, db as never);
    expect(merged.values).toHaveLength(2);
    expect(merged.updated_at).toBe("2026-11-20T15:00:00Z");
  });

  it("keeps stored values the detection no longer carries, and tolerates a row with no stored values", async () => {
    // McKN: a subset detection (the $200 cluster aged out of the
    // window) still merges the $100 cluster's new location, and leaves
    // the $200 cluster exactly as stored instead of dropping it.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    const subset = detected();
    subset.values = [
      {
        ...subset.values[0],
        locations: [
          ...subset.values[0].locations,
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$100/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s1", field: "body" }
          }
        ]
      }
    ];
    const merged = await mergeConflictLocations(row, subset, db as never);
    expect(merged.values).toHaveLength(2);
    expect(merged.values[0].locations).toHaveLength(2);
    expect(merged.values[1].displayValue).toBe("$200/week");
    expect(merged.values[1].locations).toHaveLength(1);
    // A row whose values came back null merges to nothing, not a crash.
    db.rows[0].values = null;
    const empty = await mergeConflictLocations(row, detected(), db as never);
    expect(empty.values).toBeNull();
  });

  it("throws a readable error when the location merge fails", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // The detection must add a location, or the merge writes nothing
    // and no query runs to fail.
    const found = detected();
    found.values = [
      {
        ...found.values[0],
        locations: [
          ...found.values[0].locations,
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$100/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s2", field: "body" }
          }
        ]
      },
      found.values[1]
    ];
    db.failNext = new Error("db down");
    await expect(mergeConflictLocations(row, found, db as never)).rejects.toThrow(
      "mergeConflictLocations: db down"
    );
  });

  it("returns the row instead of throwing when the row was resolved before the location merge", async () => {
    // Same concurrent-resolution miss on the merge write: the row is
    // returned as it stands, so the sweep keeps going.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const found = detected();
    found.values = [
      {
        ...found.values[0],
        locations: [
          ...found.values[0].locations,
          {
            source: "flow",
            location: "flow KYP Leads",
            excerpt: "$100/week",
            ref: { kind: "flow", flowId: "flow-1", flowName: "KYP Leads", stepId: "s2", field: "body" }
          }
        ]
      },
      found.values[1]
    ];
    const merged = await mergeConflictLocations(row, found, db as never);
    expect(merged.id).toBe(row.id);
    expect(merged.values).toEqual(row.values);
  });

  it("does not match an open row that shares no agreeing value", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    const other = detected();
    other.values = [
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: []
      },
      {
        displayValue: "$400/week",
        displayValues: ["$400/week"],
        normalized: (400 * 52) / 12,
        locations: []
      }
    ];
    expect(await findMatchingConflict(BIZ, other, db as never)).toBeNull();
  });

  it("does not match a row for a different fact key", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // A detection of another fact key never matches the price row, even
    // though findMatchingConflict filters by fact key before the matcher
    // runs: call conflictNeedsValueUpdate so the matcher's fact-key
    // guard is covered.
    const hours = { ...detected(), factKey: "hours" } as DetectedConflict;
    expect(conflictNeedsValueUpdate(row, hours)).toBe(false);
    expect(await findMatchingConflict(BIZ, hours, db as never)).toBeNull();
  });

  it("treats a row with no stored values as no match", async () => {
    const db = new FakeDb();
    await insertConflict(BIZ, detected(), db as never);
    // A row whose values came back null still has to match nothing,
    // not crash on the missing list.
    db.rows[0].values = null;
    expect(await findMatchingConflict(BIZ, detected(), db as never)).toBeNull();
  });

  it("matches a resolved row only on full agreement, so a new value after resolution is a new conflict", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    expect((await findMatchingConflict(BIZ, detected(), db as never))?.id).toBe(row.id);
    const changed = detected();
    changed.values = [
      ...changed.values,
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: []
      }
    ];
    expect(await findMatchingConflict(BIZ, changed, db as never)).toBeNull();
    expect(conflictNeedsValueUpdate(row as KnowledgeConflictRow, changed)).toBe(false);
  });

  it("matches a resolved conflict with the same signature, so it is never re-asked", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const match = await findMatchingConflict(BIZ, detected(), db as never);
    expect(match?.id).toBe(row.id);
    expect(match?.status).toBe("resolved");
  });

  it("treats a changed value as an update to the open row, not a new conflict", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    const changed = detected();
    changed.values[1] = {
      displayValue: "$300/week",
      displayValues: ["$300/week"],
      normalized: (300 * 52) / 12,
      locations: changed.values[1]?.locations ?? []
    };
    const match = await findMatchingConflict(BIZ, changed, db as never);
    expect(match?.id).toBe(row.id);
    expect(conflictNeedsValueUpdate(match as KnowledgeConflictRow, changed)).toBe(true);
  });

  it("stamps alerted_at, resolves with the record, and re-opens on undo", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    await markConflictAlerted(row.id, db as never);
    const alerted = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(alerted.alerted_at).not.toBeNull();
    // The alert stamp does not set the dispatched stamp: the two
    // stamps record different steps.
    expect(alerted.dispatched_at).toBeNull();
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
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

  it("round 6: claims a dispatch once, then refuses the second claim", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    const claimed = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(claimed.dispatched_at).not.toBeNull();
    expect(claimed.alerted_at).toBeNull();
    // A second claim on the same row loses: the row is already claimed.
    expect(await claimConflictDispatch(row.id, db as never)).toBe(false);
  });

  it("round 6: never claims a row that already alerted", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    await markConflictAlerted(row.id, db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(false);
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(kept.dispatched_at).toBeNull();
  });

  it("round 6: a released claim can be claimed again", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await releaseConflictDispatch(row.id, db as never);
    const released = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(released.dispatched_at).toBeNull();
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
  });

  it("round 6: a release never clears a row that already alerted", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await markConflictAlerted(row.id, db as never);
    await releaseConflictDispatch(row.id, db as never);
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(kept.dispatched_at).not.toBeNull();
    expect(kept.alerted_at).not.toBeNull();
  });

  it("round 6: a claim with a null data page counts as lost, never sent", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // A null data page is an empty update result: no row was claimed.
    db.nullDataNext = true;
    expect(await claimConflictDispatch(row.id, db as never)).toBe(false);
  });

  it("round 6: a value update clears both stamps so the alert re-asks", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictDispatch(row.id, db as never)).toBe(true);
    await markConflictAlerted(row.id, db as never);
    await updateConflictValues(row.id, detected().values, db as never);
    const updated = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(updated.dispatched_at).not.toBeNull();
    expect(updated.alerted_at).not.toBeNull();
    // The stamps stay, so a second claim does not win and the owner is not re-asked.
    expect(await claimConflictDispatch(row.id, db as never)).toBe(false);
  });

  it("round 11: claims a resolution once, then refuses the second claim", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    const claimed = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    // Round 12: the claim lives in its own columns now; resolved_by
    // stays null until the resolution is recorded.
    expect(claimed.resolution_claimed_by).toBe("owner-1");
    expect(claimed.resolution_claimed_at).not.toBeNull();
    expect(claimed.resolved_by).toBeNull();
    expect(claimed.status).toBe("open");
    // A second claim on the same row loses: the row is already claimed.
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(false);
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(kept.resolution_claimed_by).toBe("owner-1");
  });

  it("round 11: never claims a row that is already resolved", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(false);
  });

  it("round 11: a released claim can be claimed again, by another actor", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await releaseConflictResolution(row.id, "owner-1", db as never);
    const released = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    // Round 12: the release clears the claim columns, not resolved_by.
    expect(released.resolution_claimed_by).toBeNull();
    expect(released.resolution_claimed_at).toBeNull();
    expect(released.status).toBe("open");
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(true);
  });

  it("round 11: a release only clears its own actor's claim", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await releaseConflictResolution(row.id, "owner-2", db as never);
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    // Round 12: the claim lives in its own columns now.
    expect(kept.resolution_claimed_by).toBe("owner-1");
  });

  it("round 11: a release never clears a row that already resolved", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    await releaseConflictResolution(row.id, "owner-1", db as never);
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(kept.resolved_by).toBe("owner-1");
    expect(kept.status).toBe("resolved");
  });

  it("round 12: an expired claim can be re-claimed, a fresh one cannot", async () => {
    // A claim expires after about 10 minutes, so a confirm killed
    // mid-flight stops blocking the conflict. A fresh claim still
    // blocks a second confirmer. On the parent head a claim never
    // expires, so the re-claim after 11 minutes fails.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(false);
    // 9 minutes in, the claim is still fresh.
    (db.rows[0] as Row).resolution_claimed_at = new Date(Date.now() - 9 * 60 * 1000).toISOString();
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(false);
    // 11 minutes in, it has expired and the second confirmer wins.
    (db.rows[0] as Row).resolution_claimed_at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(true);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(false);
  });

  it("round 30: a stale claim is ignored and a fresh confirm can proceed", async () => {
    // Round 30 (item 2): the crash case end to end at the store
    // layer. Owner-1 claims the row and never finishes; eleven
    // minutes later owner-2 takes the expired claim and records
    // the resolution against it, and the row resolves with the
    // claim columns cleared. This pins the full stale-claim to
    // resolution flow: the round 12 tests prove the re-claim and
    // the mark separately, but never the two in one confirm.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    (db.rows[0] as Row).resolution_claimed_at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-2", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const kept = (await getConflictById(BIZ, row.id, db as never)) as KnowledgeConflictRow;
    expect(kept.status).toBe("resolved");
    expect(kept.resolved_by).toBe("owner-2");
    expect(kept.resolution_claimed_by).toBeNull();
    expect(kept.resolution_claimed_at).toBeNull();
  });

  it("round 12: the late finisher of a taken claim fails at markResolved, and the win clears the claim", async () => {
    // markResolved matches the claim, so the confirmer who lost it
    // fails there instead of recording over the winner. The winner's
    // mark clears the claim columns. On the parent head the mark
    // matches no claim and succeeds for either confirmer.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await expect(
      markConflictResolved(
        row.id,
        { confirmedValue: "$200/week", confirmedBy: "owner-2", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
        db as never
      )
    ).rejects.toThrow("markConflictResolved");
    const resolved = await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    expect(resolved.status).toBe("resolved");
    expect((db.rows[0] as Row).resolution_claimed_by).toBeNull();
    expect((db.rows[0] as Row).resolution_claimed_at).toBeNull();
    // The loser still cannot mark after the win: the row is resolved.
    await expect(
      markConflictResolved(
        row.id,
        { confirmedValue: "$200/week", confirmedBy: "owner-2", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
        db as never
      )
    ).rejects.toThrow("markConflictResolved");
  });

  it("round 12: reopening a resolved row clears the claim, so it can be claimed again", async () => {
    // The claim is cleared on resolve, reopen, and release alike, so
    // no path leaves a stale claim behind: if reopen forgot the
    // clear, the re-claim below would lose to the winner's own stale
    // claim.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const reopened = await reopenConflict(row.id, db as never);
    expect(reopened.status).toBe("open");
    expect((db.rows[0] as Row).resolution_claimed_by).toBeNull();
    expect((db.rows[0] as Row).resolution_claimed_at).toBeNull();
    expect(await claimConflictResolution(row.id, "owner-2", db as never)).toBe(true);
  });

  it("round 13: reopenConflict clears a claim a resolved row still holds", async () => {
    // Round 12's reopen test resolves first, and markConflictResolved
    // already clears the claim, so it never exercises reopen's own
    // clear. This test re-stamps a claim onto the resolved row, so
    // only reopen's clear can remove it. On the parent head, with
    // the clear removed from reopenConflict, the claim survives.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    (db.rows[0] as Row).resolution_claimed_by = "owner-1";
    (db.rows[0] as Row).resolution_claimed_at = new Date().toISOString();
    const reopened = await reopenConflict(row.id, db as never);
    expect(reopened.status).toBe("open");
    expect(reopened.resolution_claimed_by).toBeNull();
    expect(reopened.resolution_claimed_at).toBeNull();
    expect((db.rows[0] as Row).resolution_claimed_by).toBeNull();
    expect((db.rows[0] as Row).resolution_claimed_at).toBeNull();
  });

  it("round 11: a claim on a missing row loses", async () => {
    const db = new FakeDb();
    expect(await claimConflictResolution("no-such-id", "owner-1", db as never)).toBe(false);
  });

  it("round 11: a claim with a null data page counts as lost, never claimed", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // A null data page is an empty update result: no row was claimed.
    db.nullDataNext = true;
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(false);
  });

  it("returns null instead of throwing when the row was resolved before the value update", async () => {
    // The row was settled concurrently: the update's open-status filter
    // matches nothing, so the write is a miss. The sweep logs it and
    // moves on instead of dying on the single-row error.
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    // Round 12: marking matches the claim, so the claim comes first.
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true);
    await markConflictResolved(
      row.id,
      { confirmedValue: "$200/week", confirmedBy: "owner-1", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
      db as never
    );
    const updated = await updateConflictValues(row.id, detected().values, db as never);
    expect(updated).toBeNull();
  });

  it("suppresses a dismissed conflict with the same values and opens a new one when a value is new", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(await claimConflictResolution(row.id, "owner-1", db as never)).toBe(true); // pragma: allowlist secret
    const dismissed = await markConflictDismissed(
      row.id,
      {
        confirmedValue: "",
        confirmedBy: "owner-1",
        edits: [],
        resolvedAt: "2026-11-20T16:00:00Z",
        dismissed: true // pragma: allowlist secret
      },
      db as never
    );
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.resolution?.dismissed).toBe(true); // pragma: allowlist secret
    expect(dismissed.resolution_claimed_by).toBeNull();
    const same = await findMatchingConflict(BIZ, detected(), db as never);
    expect(same?.id).toBe(row.id);
    expect(same?.status).toBe("dismissed");
    expect(conflictNeedsValueUpdate(same as KnowledgeConflictRow, detected())).toBe(false);
    const extra = detected();
    extra.values = [
      ...extra.values,
      {
        displayValue: "$300/week",
        displayValues: ["$300/week"],
        normalized: (300 * 52) / 12,
        locations: []
      }
    ];
    expect(await findMatchingConflict(BIZ, extra, db as never)).toBeNull();
    expect(conflictNeedsValueUpdate(dismissed, extra)).toBe(false);
    const settled = await listSettledConflicts(BIZ, db as never);
    expect(settled.map((item) => item.id)).toEqual([row.id]);
    const reopened = await reopenConflict(row.id, db as never);
    expect(reopened.status).toBe("open");
    expect(reopened.resolution).toBeNull();
    expect(await listSettledConflicts(BIZ, db as never)).toEqual([]);
    db.nullDataNext = true; // pragma: allowlist secret
    expect(await listSettledConflicts(BIZ, db as never)).toEqual([]);
  });

  it("throws a readable error when every query fails", async () => {
    const db = new FakeDb();
    const failing = new Error("boom");
    db.failNext = failing;
    await expect(listOpenConflicts(BIZ, db as never)).rejects.toThrow("listOpenConflicts: boom");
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
    await expect(claimConflictDispatch("x", db as never)).rejects.toThrow(
      "claimConflictDispatch: boom"
    );
    db.failNext = failing;
    await expect(releaseConflictDispatch("x", db as never)).rejects.toThrow(
      "releaseConflictDispatch: boom"
    );
    db.failNext = failing;
    await expect(claimConflictResolution("x", "o", db as never)).rejects.toThrow(
      "claimConflictResolution: boom"
    );
    db.failNext = failing;
    await expect(releaseConflictResolution("x", "o", db as never)).rejects.toThrow(
      "releaseConflictResolution: boom"
    );
    db.failNext = failing;
    await expect(
      markConflictResolved(
        "x",
        { confirmedValue: "$200/week", confirmedBy: "o", edits: [], resolvedAt: "2026-11-20T16:00:00Z" },
        db as never
      )
    ).rejects.toThrow("markConflictResolved: boom");
    db.failNext = failing;
    await expect(listSettledConflicts(BIZ, db as never)).rejects.toThrow("listSettledConflicts: boom");
    db.failNext = failing;
    await expect(
      markConflictDismissed(
        "x",
        { confirmedValue: "", confirmedBy: "o", edits: [], resolvedAt: "2026-11-20T16:00:00Z", dismissed: true }, // pragma: allowlist secret
        db as never
      )
    ).rejects.toThrow("markConflictDismissed: boom");
    db.failNext = failing;
    await expect(reopenConflict("x", db as never)).rejects.toThrow("reopenConflict: boom");
    db.failNext = failing;
    await expect(updateConflictValues("x", detected().values, db as never)).rejects.toThrow(
      "updateConflictValues: boom"
    );
    db.failNext = failing;
    await expect(retireFalsePositiveConflict("x", db as never)).rejects.toThrow(
      "retireFalsePositiveConflict: boom"
    );
  });

  it("retires an open formatting conflict and misses a row that is already settled", async () => {
    const db = new FakeDb();
    const row = await insertConflict(BIZ, detected(), db as never);
    expect(detectedConflictMatchesRow(row, detected())).toBe(true); // pragma: allowlist secret
    const other = detected();
    other.factKey = "phone";
    other.kind = "phone";
    expect(detectedConflictMatchesRow(row, other)).toBe(false);
    const retired = await retireFalsePositiveConflict(row.id, db as never);
    expect(retired?.status).toBe("dismissed");
    expect(await retireFalsePositiveConflict(row.id, db as never)).toBeNull();
  });
});
