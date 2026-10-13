import { describe, expect, it } from "vitest";
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  ilikeOrFilter,
  keysetOrFilter,
  keysetPhase,
  mergeKeysetArms,
  newestGroupsCoverPage,
  quotedIlikePattern,
  quoteFilterLiteral,
  readNullsLastPage,
  sliceKeysetPage
} from "@/lib/dashboard/keyset";

describe("keyset cursors", () => {
  it("round-trips a timestamp and an id", () => {
    const raw = encodeKeysetCursor("2026-09-28T15:04:05.123Z", "abc-123");
    expect(decodeKeysetCursor(raw)).toEqual({
      at: "2026-09-28T15:04:05.123Z",
      id: "abc-123"
    });
  });

  it("keeps an empty sort value as the nulls-last phase", () => {
    const raw = encodeKeysetCursor("", "row-9");
    expect(raw.startsWith("|")).toBe(true);
    expect(decodeKeysetCursor(raw)).toEqual({ at: "", id: "row-9" });
    expect(keysetPhase(raw)).toEqual({ phase: "nulls", afterId: "row-9" });
  });

  it("treats a missing cursor as the first values page", () => {
    expect(encodeKeysetCursor(null, "id-1")).toBe("|id-1");
    expect(encodeKeysetCursor(undefined, "id-1")).toBe("|id-1");
    expect(decodeKeysetCursor(null)).toBeNull();
    expect(decodeKeysetCursor("")).toBeNull();
    expect(decodeKeysetCursor("no-separator")).toBeNull();
    expect(decodeKeysetCursor("trailing|")).toBeNull();
    expect(keysetPhase(undefined)).toEqual({ phase: "values", cursor: null });
  });

  it("splits on the last pipe so a sort value can contain one", () => {
    expect(decodeKeysetCursor("a|b|id-1")).toEqual({ at: "a|b", id: "id-1" });
  });
});

describe("filter text", () => {
  it("quotes timestamps and escapes quotes and backslashes", () => {
    expect(quoteFilterLiteral("2026-09-28T00:00:00.000Z")).toBe(
      '"2026-09-28T00:00:00.000Z"'
    );
    expect(quoteFilterLiteral('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteFilterLiteral("a\\b")).toBe('"a\\\\b"');
  });

  it("builds the same ILIKE pattern listCustomerMemories has always sent", () => {
    expect(quotedIlikePattern("Joe")).toBe('"%Joe%"');
    expect(quotedIlikePattern("Smith, LLC")).toBe('"%Smith, LLC%"');
    expect(quotedIlikePattern("127.0.0.1")).toBe('"%127.0.0.1%"');
    expect(quotedIlikePattern("100%")).toBe('"%100\\\\%%"');
    expect(quotedIlikePattern("snake_case")).toBe('"%snake\\\\_case%"');
    expect(quotedIlikePattern('Joe "the Plumber"')).toBe('"%Joe \\"the Plumber\\"%"');
    expect(quotedIlikePattern("a\\b")).toBe('"%a\\\\b%"');
    expect(ilikeOrFilter(["display_name", "customer_e164"], "Joe")).toBe(
      'display_name.ilike."%Joe%",customer_e164.ilike."%Joe%"'
    );
    expect(ilikeOrFilter(["display_name"], "  ")).toBeNull();
    expect(ilikeOrFilter([], "Joe")).toBeNull();
  });

  it("compares the sort column, then the id, in the requested direction", () => {
    const cursor = { at: "2026-09-28T00:00:00.000Z", id: "id-1" };
    expect(keysetOrFilter("created_at", cursor, "desc")).toBe(
      'created_at.lt."2026-09-28T00:00:00.000Z",and(created_at.eq."2026-09-28T00:00:00.000Z",id.lt."id-1")'
    );
    expect(keysetOrFilter("created_at", cursor, "asc")).toContain("created_at.gt.");
  });
});

describe("sliceKeysetPage", () => {
  const rows = [
    { at: "b", id: "2" },
    { at: "a", id: "1" }
  ];

  it("returns a cursor when the fetch included the extra row", () => {
    const page = sliceKeysetPage(rows, 1, (row) => row);
    expect(page.rows).toEqual([rows[0]]);
    expect(page.nextCursor).toBe("b|2");
  });

  it("returns no cursor at the end of the list", () => {
    const page = sliceKeysetPage(rows, 5, (row) => row);
    expect(page.rows).toHaveLength(2);
    expect(page.nextCursor).toBeNull();
  });
});

describe("readNullsLastPage", () => {
  it("does not read the null tail when the value page is full", async () => {
    let nullReads = 0;
    const page = await readNullsLastPage({
      limit: 1,
      cursor: null,
      readValues: async () => [
        { at: "2", id: "b" },
        { at: "1", id: "a" }
      ],
      readNulls: async () => {
        nullReads += 1;
        return [];
      },
      cursorOf: (row) => row
    });
    expect(nullReads).toBe(0);
    expect(page.nextCursor).toBe("2|b");
  });

  it("fills a short value page from the null tail", async () => {
    const page = await readNullsLastPage({
      limit: 2,
      cursor: null,
      readValues: async () => [{ at: "2" as string | null, id: "b" }],
      readNulls: async () => [{ at: null as string | null, id: "n1" }],
      cursorOf: (row) => ({ at: row.at, id: row.id })
    });
    expect(page.rows.map((row) => row.id)).toEqual(["b", "n1"]);
    expect(page.nextCursor).toBeNull();
  });

  it("walks the null tail after an empty-at cursor", async () => {
    const page = await readNullsLastPage({
      limit: 1,
      cursor: "|n1",
      readValues: async () => {
        throw new Error("values should not be read");
      },
      readNulls: async (afterId, limit) => {
        expect(afterId).toBe("n1");
        expect(limit).toBe(2);
        return [
          { at: null, id: "n2" },
          { at: null, id: "n3" }
        ];
      },
      cursorOf: (row) => ({ at: row.at, id: row.id })
    });
    expect(page.rows.map((row) => row.id)).toEqual(["n2"]);
    expect(page.nextCursor).toBe("|n2");
  });

  it("cursors a short value page from whichever tail row was kept", async () => {
    const valued = await readNullsLastPage({
      limit: 1,
      cursor: null,
      readValues: async () => [{ at: "2" as string | null, id: "b" }],
      readNulls: async () => [
        { at: null as string | null, id: "n1" },
        { at: "x", id: "n2" }
      ],
      cursorOf: (row) => ({ at: row.at, id: row.id })
    });
    expect(valued.nextCursor).toBe("2|b");

    const emptyAt = await readNullsLastPage({
      limit: 1,
      cursor: null,
      readValues: async () => [],
      readNulls: async () => [
        { at: "" as string | null, id: "n1" },
        { at: "x", id: "n2" }
      ],
      cursorOf: (row) => ({ at: row.at, id: row.id })
    });
    expect(emptyAt.nextCursor).toBe("|n1");
  });
});

describe("newestGroupsCoverPage", () => {
  it("stops only when the group past the page is newer than the oldest row read", () => {
    expect(newestGroupsCoverPage(["3", "2", "1"], 2, "0")).toBe(true);
    expect(newestGroupsCoverPage(["3", "2", "1"], 2, "1")).toBe(false);
    expect(newestGroupsCoverPage(["3", "2"], 2, "0")).toBe(false);
  });
});

describe("mergeKeysetArms", () => {
  const cursorOf = (row: { at: string; id: string }) => row;

  it("keeps the cursor of the last real row", () => {
    const page = mergeKeysetArms(
      [
        [
          { at: "3", id: "a" },
          { at: "1", id: "c" }
        ],
        [{ at: "2", id: "b" }]
      ],
      2,
      (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0),
      (row) => row.id,
      cursorOf
    );
    expect(page.rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(page.nextCursor).toBe("2|b");
  });

  it("drops a duplicate id and still signals more when an arm was truncated", () => {
    const page = mergeKeysetArms(
      [
        [
          { at: "3", id: "a" },
          { at: "1", id: "a" },
          { at: "0", id: "a" }
        ]
      ],
      2,
      (a, b) => (a.at < b.at ? 1 : -1),
      (row) => row.id,
      cursorOf
    );
    expect(page.rows).toEqual([{ at: "3", id: "a" }]);
    expect(page.nextCursor).toBe("3|a");
  });

  it("orders tied sort values by id, including a duplicate id", () => {
    const page = mergeKeysetArms(
      [
        [
          { at: "1", id: "b" },
          { at: "1", id: "a" },
          { at: "1", id: "a" }
        ]
      ],
      5,
      () => 0,
      (row) => row.id,
      (row) => row
    );
    expect(page.rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(page.nextCursor).toBeNull();
    const greaterFirst = mergeKeysetArms(
      [[{ at: "1", id: "a" }, { at: "1", id: "z" }]],
      5,
      () => 0,
      (row) => row.id,
      (row) => row
    );
    expect(greaterFirst.rows.map((row) => row.id)).toEqual(["a", "z"]);
  });

  it("ends when every arm fit and nothing was truncated", () => {
    const page = mergeKeysetArms(
      [[{ at: "3", id: "a" }]],
      2,
      () => 0,
      (row) => row.id,
      cursorOf
    );
    expect(page.nextCursor).toBeNull();
  });
});
