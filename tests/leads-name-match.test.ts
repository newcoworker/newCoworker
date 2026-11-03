import { describe, expect, it } from "vitest";
import { matchByFoldedName } from "@/lib/leads/name-match";

const roster = [
  { id: "dave", name: "Dave Lane" },
  { id: "gabby", name: "Gabrielle Mota" },
  { id: "david", name: "David Smith" }
];

describe("matchByFoldedName", () => {
  it("folds DAVID onto Dave Lane when that is the only Dave", () => {
    const onlyDave = roster.filter((row) => row.id !== "david");
    expect(matchByFoldedName(onlyDave, "DAVID", (row) => row.name)).toEqual({
      kind: "one",
      item: onlyDave[0]
    });
    expect(matchByFoldedName(onlyDave, "Dave", (row) => row.name).kind).toBe("one");
  });

  it("asks back when two teammates fit, and misses a blank query", () => {
    expect(matchByFoldedName(roster, "David", (row) => row.name)).toEqual({
      kind: "ambiguous",
      names: ["Dave Lane", "David Smith"]
    });
    expect(matchByFoldedName(roster, "a", (row) => row.name)).toEqual({ kind: "none" });
    expect(matchByFoldedName(roster, "Priya", (row) => row.name)).toEqual({ kind: "none" });
  });

  it("matches a short query that is not a token, and a name contained in the query", () => {
    expect(matchByFoldedName([{ id: "1", name: "Alex" }], "zz", (row) => row.name).kind).toBe(
      "none"
    );
    expect(matchByFoldedName([{ id: "1", name: "Dave" }], "Dave Lane", (row) => row.name)).toEqual({
      kind: "one",
      item: { id: "1", name: "Dave" }
    });
    const twins = [
      { id: "1", name: "Sam" },
      { id: "2", name: "Sam" }
    ];
    expect(matchByFoldedName(twins, "Sam", (row) => row.name).kind).toBe("ambiguous");
  });

  it("asks back when one exact name also partially matches another", () => {
    const rows = [
      { id: "1", name: "Dan" },
      { id: "2", name: "Daniel" }
    ];
    expect(matchByFoldedName(rows, "Dan", (row) => row.name)).toEqual({
      kind: "ambiguous",
      names: ["Dan", "Daniel"]
    });
    const davids = [
      { id: "1", name: "David" },
      { id: "2", name: "David Herring" }
    ];
    expect(matchByFoldedName(davids, "David", (row) => row.name)).toEqual({
      kind: "ambiguous",
      names: ["David", "David Herring"]
    });
  });

  it("does not match Ann inside Joanne, or a query shorter than 3 letters", () => {
    const people = [
      { id: "1", name: "Joanne" },
      { id: "2", name: "Ann" },
      { id: "3", name: "Alice" }
    ];
    expect(matchByFoldedName(people, "Ann", (row) => row.name)).toEqual({
      kind: "one",
      item: people[1]
    });
    expect(matchByFoldedName([{ id: "1", name: "Joanne" }], "Ann", (row) => row.name)).toEqual({
      kind: "none"
    });
    expect(matchByFoldedName([{ id: "1", name: "Alice" }], "Al", (row) => row.name)).toEqual({
      kind: "none"
    });
    expect(matchByFoldedName([{ id: "1", name: "Al" }], "Al", (row) => row.name)).toEqual({
      kind: "one",
      item: { id: "1", name: "Al" }
    });
    expect(matchByFoldedName([{ id: "1", name: "Ann" }], "a b", (row) => row.name)).toEqual({
      kind: "none"
    });
  });

  it("keeps an exact multi-word name when a shorter name also fits", () => {
    const rows = [
      { id: "1", name: "David" },
      { id: "2", name: "David Herring" }
    ];
    expect(matchByFoldedName(rows, "David Herring", (row) => row.name)).toEqual({
      kind: "one",
      item: rows[1]
    });
  });
});
