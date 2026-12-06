import { describe, expect, it } from "vitest";

import { loadPortalUpdatesDigest } from "@/lib/portal-updates/digest";

type Row = Record<string, unknown>;

const BIZ = "biz-a";

/**
 * A miniature PostgREST: answers the digest queries against a seeded row
 * set, so the counts and the table preference are proved against real query
 * shapes instead of a scripted order. Count queries (head: true) return the
 * matching count; row queries return the matching rows, most recent first,
 * capped at the limit. Error injection is keyed on the sorted status set.
 */
function makeDigestDb(
  rows: Row[],
  opts: {
    countErrorFor?: string[];
    nullCountFor?: string[];
    rowsErrorFor?: string[];
    nonArrayDataFor?: string[];
  } = {}
) {
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const key = (statuses: string[] | null) =>
    statuses ? [...statuses].sort().join(",") : "(all)";
  const from = (table: string) => {
    let statuses: string[] | null = null;
    let limitN: number | null = null;
    let headCount = false;
    const builder: Record<string, unknown> = {};
    builder["select"] = (...args: unknown[]) => {
      calls.push({ table, name: "select", args });
      const selectOpts = args[1] as { count?: string; head?: boolean } | undefined;
      headCount = selectOpts?.count === "exact" && selectOpts?.head === true;
      return builder;
    };
    builder["eq"] = (...args: unknown[]) => {
      calls.push({ table, name: "eq", args });
      return builder;
    };
    builder["in"] = (col: string, values: unknown) => {
      calls.push({ table, name: "in", args: [col, values] });
      if (col === "status") statuses = values as string[];
      return builder;
    };
    builder["order"] = (...args: unknown[]) => {
      calls.push({ table, name: "order", args });
      return builder;
    };
    builder["limit"] = (n: number) => {
      calls.push({ table, name: "limit", args: [n] });
      limitN = n;
      return builder;
    };
    builder["then"] = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const k = key(statuses);
      if (headCount && opts.countErrorFor && key(opts.countErrorFor) === k) {
        return Promise.resolve({ data: [], count: null, error: { message: "count down" } }).then(
          resolve,
          reject
        );
      }
      if (!headCount && opts.rowsErrorFor && key(opts.rowsErrorFor) === k) {
        return Promise.resolve({ data: null, count: null, error: { message: "rows down" } }).then(
          resolve,
          reject
        );
      }
      if (!headCount && opts.nonArrayDataFor && key(opts.nonArrayDataFor) === k) {
        return Promise.resolve({ data: "not-an-array", count: null, error: null }).then(
          resolve,
          reject
        );
      }
      const matching = rows.filter((r) => !statuses || statuses.includes(String(r.status)));
      const sorted = [...matching].sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
      );
      const sliced = limitN === null ? sorted : sorted.slice(0, limitN);
      if (headCount) {
        const count =
          opts.nullCountFor && key(opts.nullCountFor) === k ? null : matching.length;
        return Promise.resolve({ data: [], count, error: null }).then(resolve, reject);
      }
      return Promise.resolve({ data: sliced, count: null, error: null }).then(resolve, reject);
    };
    return builder;
  };
  return { db: { from }, calls };
}

const row = (id: string, status: string, createdAt: string): Row => ({
  id,
  state: "nurture",
  partner: "referral_exchange",
  reason: "paused",
  conversion_kind: null,
  reached: false,
  first_name: "Jim",
  next_touch_at: null,
  status,
  attempts: 0,
  last_error: status === "failed" ? "render_failed: timeout" : null,
  screenshot_path: null,
  dry_run: false,
  created_at: createdAt
});

const minutes = (base: string, n: number) =>
  new Date(Date.parse(base) + n * 60_000).toISOString();

describe("loadPortalUpdatesDigest", () => {
  it("counts a failed row older than the 100 most recent posted rows, and shows it", async () => {
    const posted = Array.from({ length: 100 }, (_, i) =>
      row(`posted-${i}`, "posted", minutes("2026-11-20T00:00:00.000Z", i))
    );
    const failed = row("failed-1", "failed", "2026-11-19T23:00:00.000Z");
    const { db } = makeDigestDb([...posted, failed]);
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts).toEqual({
      posted: 100,
      pending: 0,
      skipped: 0,
      failed: 1,
      dryRun: 0,
      superseded: 0
    });
    expect(out.rows.map((r) => r.id)).toContain("failed-1");
  });

  it("counts every pending row when posted rows push past the page", async () => {
    const posted = Array.from({ length: 80 }, (_, i) =>
      row(`posted-${i}`, "posted", minutes("2026-11-20T00:00:00.000Z", i))
    );
    const pending = Array.from({ length: 30 }, (_, i) =>
      row(`pending-${i}`, "pending", minutes("2026-11-19T20:00:00.000Z", i))
    );
    const { db } = makeDigestDb([...posted, ...pending]);
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts.pending).toBe(30);
    expect(out.counts.posted).toBe(80);
    expect(out.rows.filter((r) => r.status === "pending")).toHaveLength(30);
  });

  it("prefers actionable rows in the table and fills the rest with recent settled rows", async () => {
    const posted = Array.from({ length: 150 }, (_, i) =>
      row(`posted-${i}`, "posted", minutes("2026-11-20T00:00:00.000Z", i))
    );
    const actionable = [
      row("failed-1", "failed", "2026-11-19T23:00:00.000Z"),
      row("failed-2", "failed", "2026-11-19T22:00:00.000Z"),
      row("pending-1", "pending", "2026-11-19T21:00:00.000Z")
    ];
    const { db } = makeDigestDb([...posted, ...actionable]);
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.rows).toHaveLength(100);
    expect(out.rows.slice(0, 3).map((r) => r.id)).toEqual(["failed-1", "failed-2", "pending-1"]);
    expect(out.rows.slice(3).every((r) => r.status === "posted")).toBe(true);
    expect(out.counts).toEqual({
      posted: 150,
      pending: 1,
      skipped: 0,
      failed: 2,
      dryRun: 0,
      superseded: 0
    });
  });

  it("caps the table at 100 actionable rows and still counts the rest", async () => {
    const pending = Array.from({ length: 120 }, (_, i) =>
      row(`pending-${i}`, "pending", minutes("2026-11-20T00:00:00.000Z", i))
    );
    const { db, calls } = makeDigestDb(pending);
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts.pending).toBe(120);
    expect(out.rows).toHaveLength(100);
    // A full actionable page means no fill query ran.
    const limits = calls.filter((c) => c.name === "limit").map((c) => c.args[0]);
    expect(limits).toEqual([100]);
  });

  it("returns zero counts and no rows for an empty set", async () => {
    const { db } = makeDigestDb([]);
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts).toEqual({
      posted: 0,
      pending: 0,
      skipped: 0,
      failed: 0,
      dryRun: 0,
      superseded: 0
    });
    expect(out.rows).toEqual([]);
  });

  it("counts a status as zero when its count query errors, and keeps the rest", async () => {
    const rows = [
      ...Array.from({ length: 5 }, (_, i) =>
        row(`posted-${i}`, "posted", minutes("2026-11-20T00:00:00.000Z", i))
      ),
      row("failed-1", "failed", "2026-11-19T23:00:00.000Z"),
      row("failed-2", "failed", "2026-11-19T22:00:00.000Z")
    ];
    const { db } = makeDigestDb(rows, { countErrorFor: ["failed"] });
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts.failed).toBe(0);
    expect(out.counts.posted).toBe(5);
    // The row queries are unaffected, so the failed rows still surface.
    expect(out.rows.map((r) => r.id)).toContain("failed-1");
    expect(out.rows.map((r) => r.id)).toContain("failed-2");
  });

  it("counts a status as zero when its count query returns no count", async () => {
    const rows = [row("posted-1", "posted", "2026-11-20T00:00:00.000Z")];
    const { db } = makeDigestDb(rows, { nullCountFor: ["posted"] });
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts.posted).toBe(0);
  });

  it("shows settled rows when the actionable fetch errors, and keeps the counts", async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) =>
        row(`pending-${i}`, "pending", minutes("2026-11-19T20:00:00.000Z", i))
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        row(`posted-${i}`, "posted", minutes("2026-11-20T00:00:00.000Z", i))
      )
    ];
    const { db } = makeDigestDb(rows, {
      rowsErrorFor: ["pending", "processing", "failed", "skipped"]
    });
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts).toEqual({
      posted: 5,
      pending: 3,
      skipped: 0,
      failed: 0,
      dryRun: 0,
      superseded: 0
    });
    expect(out.rows.map((r) => r.status)).toEqual([
      "posted",
      "posted",
      "posted",
      "posted",
      "posted"
    ]);
  });

  it("treats a non-array row payload as no rows for that fetch", async () => {
    const rows = [row("posted-1", "posted", "2026-11-20T00:00:00.000Z")];
    const { db } = makeDigestDb(rows, {
      nonArrayDataFor: ["pending", "processing", "failed", "skipped"]
    });
    const out = await loadPortalUpdatesDigest(db as never, BIZ);
    expect(out.counts.posted).toBe(1);
    // The actionable fetch contributed nothing (its payload was not an
    // array), so the table fills with the settled rows instead.
    expect(out.rows.map((r) => r.id)).toEqual(["posted-1"]);
  });

  it("asks for head counts, not row payloads, for the per-status counts", async () => {
    const { db, calls } = makeDigestDb([row("posted-1", "posted", "2026-11-20T00:00:00.000Z")]);
    await loadPortalUpdatesDigest(db as never, BIZ);
    const selects = calls.filter((c) => c.name === "select");
    const headCounts = selects.filter(
      (c) =>
        (c.args[1] as { count?: string; head?: boolean } | undefined)?.count === "exact" &&
        (c.args[1] as { count?: string; head?: boolean } | undefined)?.head === true
    );
    expect(headCounts).toHaveLength(6);
  });
});
