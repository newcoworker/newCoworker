import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { scanResidencyReads } from "./helpers/residency-read-scan";

/**
 * The residency-read scanner over a fixture tree.
 *
 * This pins the scanner's verdicts without running it over the whole repo
 * (that is tests/residency-read-coverage.test.ts). It also pins the
 * scanner's parser: the helper parses with the TS 7.1 standalone parser
 * APIs (`typescript/sync` and `typescript/ast`, imported here through the
 * `@typescript/native` alias), not the TS 6 compiler API. The TS 6
 * side-by-side stays only for ESLint; see
 * tests/typescript-side-by-side.test.ts.
 */

const fixtures: Record<string, string> = {
  "src/central.ts": `import { db } from "./db";

export async function getContacts() {
  const { data } = await db.from("contacts").select("*");
  return data;
}
`,
  "src/routed.ts": `import { db } from "./db";
import { readMovedRows } from "@/lib/residency/read";

export async function getEmailLog(businessId: string) {
  const rows = await readMovedRows({ table: "email_log", businessId });
  const legacy = await db.from("email_log").select("*");
  return rows ?? legacy;
}
`,
  "src/dynamic.ts": `import { db } from "./db";

export async function getDynamic(table: string) {
  return db.from(table).select("*");
}
`,
  "src/write.ts": `import { db } from "./db";

export async function writeEmailLog() {
  await db.from("email_log").insert({ id: "1" });
}
`,
  "src/noise.ts": `/**
 * Example from the docs: db.from("contacts") must not count.
 */
export function listNumbers() {
  return Array.from([1, 2, 3]);
}
`
};

let fixtureRoot = "";

function buildFixtureTree(
  tree: Record<string, string> = fixtures
): string {
  fixtureRoot = mkdtempSync(join(tmpdir(), "residency-scan-"));
  for (const dir of ["src", "supabase/functions", "vps/voice-bridge/src"]) {
    mkdirSync(join(fixtureRoot, dir), { recursive: true });
  }
  for (const [rel, text] of Object.entries(tree)) {
    writeFileSync(join(fixtureRoot, rel), text);
  }
  return fixtureRoot;
}

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  fixtureRoot = "";
});

describe("scanResidencyReads over a fixture tree", () => {
  it("separates a central read, a routed read, a dynamic read, and a write", () => {
    const root = buildFixtureTree();
    const result = scanResidencyReads(root);

    expect(result.sites).toEqual([
      {
        file: "src/central.ts",
        fn: "getContacts",
        table: "contacts",
        line: 4,
        routed: false
      },
      {
        file: "src/routed.ts",
        fn: "getEmailLog",
        table: "email_log",
        line: 6,
        routed: true
      }
    ]);
    expect(result.dynamic).toEqual([
      {
        file: "src/dynamic.ts",
        fn: "getDynamic",
        line: 4,
        argText: "table",
        verb: "select"
      }
    ]);
    expect(result.writeSites).toBe(1);
    expect(result.filesParsed).toBe(5);
  });

  it("does not count a docblock example or Array.from as a read", () => {
    const root = buildFixtureTree();
    const result = scanResidencyReads(root);
    expect(
      result.sites.filter((s) => s.file === "src/noise.ts")
    ).toEqual([]);
    expect(
      result.dynamic.filter((d) => d.file === "src/noise.ts")
    ).toEqual([]);
  });
});

/**
 * Parity pins for the parser port. Every shape below was recorded against
 * the TS 6 parser before the helper moved to the TS 7.1 standalone parser
 * APIs, so a verdict change here is a port regression, not a new opinion
 * about what counts as a read.
 */
describe("scanResidencyReads parser parity shapes", () => {
  it("keeps marker, nesting, template, storage, and chain verdicts", () => {
    const root = buildFixtureTree({
      "src/marker.ts": `import { db } from "./db";

export async function getMarked() {
  // residency: routed
  const { data } = await db.from("contacts").select("*");
  return data;
}
`,
      "src/nested.ts": `import { db } from "./db";
import { readMovedRows } from "@/lib/residency/read";

export async function getNested(ids: string[]) {
  const base = { table: "contacts" as const };
  const rows = await readMovedRows(base);
  return ids.map(async () => db.from("contacts").select("*"));
}
`,
      "src/shapes.ts": `import { db } from "./db";

export const getArrow = async () => db.from(\`contacts\`).select("*");

export class Reader {
  async getMethod() {
    return db.from("email_log") /* pick */ .eq("id", "1").select("*");
  }
}

export async function getStorage(bucket: string) {
  return db.storage.from(bucket).download("x");
}

export async function getNoVerb() {
  return db.from("contacts");
}
`,
      "src/dynamic-write.ts": `import { db } from "./db";

export async function writeDynamic(table: string) {
  return db.from(table).insert({ id: "1" });
}

export async function insertThenSelect() {
  return db.from("contacts").insert({ id: "1" }).select("*");
}
`,
      "src/view.tsx": `import { db } from "./db";

export async function View() {
  const { data } = await db.from("contacts").select("*");
  return <div>{String(data)}</div>;
}
`
    });
    const result = scanResidencyReads(root);

    expect(result.sites).toEqual([
      {
        file: "src/marker.ts",
        fn: "getMarked",
        table: "contacts",
        line: 5,
        routed: true
      },
      {
        file: "src/nested.ts",
        fn: "getNested",
        table: "contacts",
        line: 7,
        routed: true
      },
      {
        file: "src/shapes.ts",
        fn: "getArrow",
        table: "contacts",
        line: 3,
        routed: false
      },
      {
        file: "src/shapes.ts",
        fn: "getMethod",
        table: "email_log",
        line: 7,
        routed: false
      },
      {
        file: "src/shapes.ts",
        fn: "getNoVerb",
        table: "contacts",
        line: 16,
        routed: false
      },
      {
        file: "src/view.tsx",
        fn: "View",
        table: "contacts",
        line: 4,
        routed: false
      }
    ]);
    expect(result.dynamic).toEqual([
      {
        file: "src/dynamic-write.ts",
        fn: "writeDynamic",
        line: 4,
        argText: "table",
        verb: "insert"
      }
    ]);
    expect(result.writeSites).toBe(1);
    expect(result.filesParsed).toBe(5);
  });
});
