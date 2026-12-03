import { describe, expect, it } from "vitest";

import {
  findDuplicateEmailGroups,
  loadDuplicateReportRows,
  parseReportSince,
  type DuplicateReportRow
} from "@/lib/contacts/import-duplicates";

/**
 * Fail-first coverage for the --since option and placeholder-plus-phone
 * pairs of debug/contact-import-duplicates-report.ts. The report script
 * itself is a thin runner over these pure functions (it does the live
 * Supabase read); the grouping, the since boundary, and the date
 * validation all live here so they are testable without a database.
 */

const BIZ = "00000000-0000-0000-0000-000000000001";
const SINCE = "2026-11-20T00:00:00.000Z";

function row(over: Partial<DuplicateReportRow> & { customer_e164: string }): DuplicateReportRow {
  return {
    id: over.id ?? `id-${over.customer_e164}`,
    business_id: over.business_id ?? BIZ,
    customer_e164: over.customer_e164,
    email: "email" in over ? (over.email ?? null) : "jane@example.com",
    created_at: over.created_at ?? "2026-11-21T10:00:00.000Z",
    updated_at: over.updated_at ?? over.created_at ?? "2026-11-21T10:00:00.000Z"
  };
}

describe("parseReportSince", () => {
  it("accepts a full ISO timestamp unchanged", () => {
    expect(parseReportSince("2026-11-20T08:30:00.000Z", "2026-11-23T00:00:00.000Z")).toBe(
      "2026-11-20T08:30:00.000Z"
    );
  });

  it("accepts a date-only value as UTC midnight", () => {
    expect(parseReportSince("2026-11-20", "2026-11-23T00:00:00.000Z")).toBe(
      "2026-11-20T00:00:00.000Z"
    );
  });

  it("falls back to the default when no --since is given", () => {
    expect(parseReportSince(undefined, "2026-11-23T00:00:00.000Z")).toBe(
      "2026-11-23T00:00:00.000Z"
    );
  });

  it("refuses garbage input", () => {
    for (const bad of [
      "banana",
      "2026-13-01",
      "2026-02-30",
      "",
      "next tuesday",
      "2026/11/40",
      "2026-01-01T25:00:00Z"
    ]) {
      expect(() => parseReportSince(bad, SINCE)).toThrow("--since");
    }
  });
});

describe("findDuplicateEmailGroups", () => {
  it("includes a pair when both contacts changed after --since", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ customer_e164: "+15550001111", created_at: "2026-11-21T10:00:00.000Z" }),
        row({ customer_e164: "+16025551234", created_at: "2026-11-22T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows).toHaveLength(2);
    expect(groups[0]?.hasPlaceholder).toBe(false);
  });

  it("excludes a pair when every contact changed before --since", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ customer_e164: "+15550001111", created_at: "2026-11-01T10:00:00.000Z" }),
        row({ customer_e164: "+16025551234", created_at: "2026-11-02T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(0);
  });

  it("falls back to created_at when updated_at is missing, and still excludes a stale pair", () => {
    const groups = findDuplicateEmailGroups(
      [
        {
          id: "id-1",
          business_id: BIZ,
          customer_e164: "+15550001111",
          email: "jane@example.com",
          created_at: "2026-11-01T10:00:00.000Z",
          updated_at: null
        },
        row({ customer_e164: "+16025551234", created_at: "2026-11-02T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(0);
  });

  it("includes a pair changed exactly at the --since boundary", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ customer_e164: "+15550001111", created_at: "2026-11-20T00:00:00.000Z" }),
        row({ customer_e164: "+16025551234", created_at: "2026-11-20T00:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(1);
  });

  it("includes a pair when only one contact changed after --since", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ customer_e164: "+15550001111", created_at: "2026-10-01T10:00:00.000Z" }),
        row({ customer_e164: "+16025551234", created_at: "2026-11-21T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(1);
  });

  it("counts an update (not just a create) as a change", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({
          customer_e164: "+15550001111",
          created_at: "2026-10-01T10:00:00.000Z",
          updated_at: "2026-11-21T09:00:00.000Z"
        }),
        row({ customer_e164: "+16025551234", created_at: "2026-10-02T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(1);
  });

  it("includes a placeholder-plus-phone pair sharing one email", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({
          customer_e164: "email:jane@example.com",
          created_at: "2026-09-01T10:00:00.000Z",
          updated_at: "2026-09-01T10:00:00.000Z"
        }),
        row({ customer_e164: "+16025551234", created_at: "2026-11-21T10:00:00.000Z" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.hasPlaceholder).toBe(true);
    expect(groups[0]?.rows.map((r) => r.customer_e164).sort()).toEqual([
      "+16025551234",
      "email:jane@example.com"
    ]);
  });

  it("does not treat two email-keyed rows as a duplicate pair", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ id: "a", customer_e164: "email:jane@example.com" }),
        row({ id: "b", customer_e164: "email:jane@example.com" })
      ],
      SINCE
    );
    expect(groups).toHaveLength(0);
  });

  it("does not group contacts with different emails or no email", () => {
    const groups = findDuplicateEmailGroups(
      [
        row({ customer_e164: "+15550001111", email: "jane@example.com" }),
        row({ customer_e164: "+16025551234", email: "other@example.com" }),
        row({ customer_e164: "+17025550000", email: null })
      ],
      SINCE
    );
    expect(groups).toHaveLength(0);
  });
});

/**
 * The report's row loading (Bugbot round 3, item 3): the --since fetch
 * alone never returns an old placeholder, so the placeholder-plus-phone
 * pair is dropped before grouping. The loader also fetches email-keyed
 * placeholders regardless of date. Same scripted-builder approach as
 * tests/phone-mismatches.test.ts: every Supabase call consumes the next
 * scripted result in call order.
 */
type Scripted = { data?: unknown; error?: unknown };

function makeReportDb(results: Scripted[]) {
  let idx = 0;
  const orCalls: unknown[][] = [];
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = () => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "or", "order", "range", "eq", "like"]) {
      builder[m] = (...args: unknown[]) => {
        if (m === "or") orCalls.push(args);
        return builder;
      };
    }
    builder["then"] = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from } as never, orCalls };
}

describe("loadDuplicateReportRows", () => {
  it("includes an old placeholder next to a phone contact changed today (Bugbot round 3, item 3)", async () => {
    const today = "2026-11-23T00:00:00.000Z";
    const phone = row({
      customer_e164: "+16025551234",
      created_at: "2026-10-01T10:00:00.000Z",
      updated_at: "2026-11-23T09:00:00.000Z"
    });
    const placeholder = row({
      id: "id-placeholder",
      customer_e164: "email:jane@example.com",
      created_at: "2026-10-15T10:00:00.000Z",
      updated_at: "2026-10-15T10:00:00.000Z"
    });
    const { db } = makeReportDb([
      { data: [phone], error: null }, // changed-since page
      { data: [placeholder], error: null } // placeholders page
    ]);
    const { rows, changedCount } = await loadDuplicateReportRows(db, BIZ, today);
    expect(changedCount).toBe(1);
    expect(rows).toHaveLength(2);
    const groups = findDuplicateEmailGroups(rows, today);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.hasPlaceholder).toBe(true);
    expect(groups[0]?.rows.map((r) => r.customer_e164).sort()).toEqual([
      "+16025551234",
      "email:jane@example.com"
    ]);
  });

  it("dedupes a placeholder that also changed since --since", async () => {
    const today = "2026-11-23T00:00:00.000Z";
    const placeholder = row({
      id: "id-placeholder",
      customer_e164: "email:jane@example.com",
      created_at: "2026-11-23T08:00:00.000Z",
      updated_at: "2026-11-23T08:00:00.000Z"
    });
    const phone = row({
      customer_e164: "+16025551234",
      created_at: "2026-11-23T09:00:00.000Z"
    });
    const { db } = makeReportDb([
      { data: [placeholder, phone], error: null }, // changed-since page
      { data: [placeholder], error: null } // placeholders page (same row again)
    ]);
    const { rows, changedCount } = await loadDuplicateReportRows(db, BIZ, today);
    expect(changedCount).toBe(2);
    expect(rows).toHaveLength(2);
  });

  it("throws when the changed-since read errors", async () => {
    const { db } = makeReportDb([
      { data: null, error: { message: "changed read down" } }
    ]);
    await expect(
      loadDuplicateReportRows(db, BIZ, "2026-11-23T00:00:00.000Z")
    ).rejects.toThrow(/loadDuplicateReportRows: changed read down/);
  });

  it("throws when the placeholder read errors", async () => {
    const { db } = makeReportDb([
      { data: [row({ customer_e164: "+16025551234" })], error: null },
      { data: null, error: { message: "placeholder read down" } }
    ]);
    await expect(
      loadDuplicateReportRows(db, BIZ, "2026-11-23T00:00:00.000Z")
    ).rejects.toThrow(/loadDuplicateReportRows: placeholder read down/);
  });

  it("works without a business filter", async () => {
    const today = "2026-11-23T00:00:00.000Z";
    const phone = row({ customer_e164: "+16025551234" });
    const placeholder = row({
      id: "id-placeholder",
      customer_e164: "email:jane@example.com",
      created_at: "2026-10-15T10:00:00.000Z",
      updated_at: "2026-10-15T10:00:00.000Z"
    });
    const { db } = makeReportDb([
      { data: [phone], error: null },
      { data: [placeholder], error: null }
    ]);
    const { rows, changedCount } = await loadDuplicateReportRows(db, null, today);
    expect(changedCount).toBe(1);
    expect(rows).toHaveLength(2);
  });

  it("pages through full pages", async () => {
    const today = "2026-11-23T00:00:00.000Z";
    const phone1 = row({ customer_e164: "+16025551234" });
    const phone2 = row({
      id: "id-phone-2",
      customer_e164: "+17025550000",
      created_at: "2026-11-23T09:00:00.000Z"
    });
    const placeholder = row({
      id: "id-placeholder",
      customer_e164: "email:jane@example.com",
      created_at: "2026-10-15T10:00:00.000Z",
      updated_at: "2026-10-15T10:00:00.000Z"
    });
    const { db } = makeReportDb([
      { data: [phone1], error: null }, // changed page 0 (full at pageSize 1)
      { data: [phone2], error: null }, // changed page 1 (full)
      { data: [], error: null }, // changed page 2 (empty, stop)
      { data: [placeholder], error: null }, // placeholders page 0 (full)
      { data: [], error: null } // placeholders page 1 (empty, stop)
    ]);
    const { rows, changedCount } = await loadDuplicateReportRows(db, BIZ, today, 1);
    expect(changedCount).toBe(2);
    expect(rows).toHaveLength(3);
  });

  it("treats a null page as empty", async () => {
    const { db } = makeReportDb([
      { data: null, error: null },
      { data: null, error: null }
    ]);
    const { rows, changedCount } = await loadDuplicateReportRows(
      db,
      BIZ,
      "2026-11-23T00:00:00.000Z"
    );
    expect(changedCount).toBe(0);
    expect(rows).toHaveLength(0);
  });

  it("quotes the --since timestamp in the changed-since .or() filter (Bugbot round 4, Ewmo)", async () => {
    const since = "2026-12-03T00:00:00.000Z";
    const { db, orCalls } = makeReportDb([
      { data: [], error: null }, // changed-since page (empty, stop)
      { data: [], error: null } // placeholders page (empty, stop)
    ]);
    await loadDuplicateReportRows(db, BIZ, since);
    // PostgREST treats `.` and `:` as reserved in the .or() grammar, so
    // an unquoted ISO timestamp breaks the read and the report never runs
    // (the placeholder fetch never starts either).
    expect(orCalls).toEqual([
      [`created_at.gte."${since}",updated_at.gte."${since}"`]
    ]);
  });
});
