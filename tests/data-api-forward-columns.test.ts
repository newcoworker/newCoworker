import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain ESM sidecar source, no types; it ships to the box as-is.
import { planWriteColumns, resolveWriteColumns } from "../vps/data-api/forward-columns.mjs";

const KNOWN = ["id", "business_id", "customer_e164"];

describe("planWriteColumns", () => {
  it("keeps every column the box already has", () => {
    expect(planWriteColumns(KNOWN, KNOWN)).toEqual({
      kept: KNOWN,
      dropped: [],
      blocked: []
    });
  });

  it("drops a column the box does not have and keeps the rest", () => {
    expect(planWriteColumns([...KNOWN, "timezone", "timezone_source"], new Set(KNOWN))).toEqual({
      kept: KNOWN,
      dropped: ["timezone", "timezone_source"],
      blocked: []
    });
  });

  it("refuses to drop a conflict key the box does not have", () => {
    expect(planWriteColumns(["id", "timezone"], KNOWN, ["id", "timezone"])).toEqual({
      kept: ["id"],
      dropped: [],
      blocked: ["timezone"]
    });
  });
});

describe("resolveWriteColumns", () => {
  it("does not reload when every column is already known", async () => {
    const calls: boolean[] = [];
    const plan = await resolveWriteColumns(KNOWN, [], async (refresh: boolean) => {
      calls.push(refresh);
      return KNOWN;
    });
    expect(plan.dropped).toEqual([]);
    expect(calls).toEqual([false]);
  });

  it("reloads once and keeps a column that appeared after boot", async () => {
    const calls: boolean[] = [];
    const plan = await resolveWriteColumns(["id", "timezone"], ["id"], async (refresh: boolean) => {
      calls.push(refresh);
      return refresh ? ["id", "timezone"] : ["id"];
    });
    expect(plan).toEqual({ kept: ["id", "timezone"], dropped: [], blocked: [] });
    expect(calls).toEqual([false, true]);
  });

  it("drops a column that is still missing after the reload", async () => {
    const plan = await resolveWriteColumns(["id", "timezone"], [], async () => ["id"]);
    expect(plan).toEqual({ kept: ["id"], dropped: ["timezone"], blocked: [] });
  });

  it("still blocks a conflict key that is missing after the reload", async () => {
    const plan = await resolveWriteColumns(["id", "timezone"], ["timezone"], async () => ["id"]);
    expect(plan).toEqual({ kept: ["id"], dropped: [], blocked: ["timezone"] });
  });
});

describe("data-api server wiring", () => {
  const server = readFileSync("vps/data-api/server.mjs", "utf8");

  it("drops unknown write columns and logs the names, not the row", () => {
    expect(server).toContain('from "./forward-columns.mjs"');
    expect(server).toContain("resolveWriteColumns");
    expect(server).toContain("data-api dropping columns the box schema does not have");
    expect(server).not.toContain("JSON.stringify(row)");
  });
});
