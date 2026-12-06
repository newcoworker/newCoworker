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
 * scanner's parser: the helper imports the `typescript` package, which the
 * TS 7 upgrade keeps on the TS 6 API through an npm alias. On the raw
 * TS 7 package the import has no compiler API, so this test fails with
 * `Cannot read properties of undefined (reading 'Latest')` before any
 * assertion runs, exactly the Test Suite failure PR #2285 first hit.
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

function buildFixtureTree(): string {
  fixtureRoot = mkdtempSync(join(tmpdir(), "residency-scan-"));
  for (const dir of ["src", "supabase/functions", "vps/voice-bridge/src"]) {
    mkdirSync(join(fixtureRoot, dir), { recursive: true });
  }
  for (const [rel, text] of Object.entries(fixtures)) {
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
