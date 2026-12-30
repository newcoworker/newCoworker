import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import ts from "typescript";

/**
 * TypeScript 7 side-by-side setup (PR #2285).
 *
 * The repo runs the two versions side by side, exactly as the TS 7
 * announcement documents ("Running Side-by-Side with TypeScript 6.0"):
 *
 *   - `typescript` is the TS 6 API via an npm alias, so typescript-eslint
 *     keeps working. It is the only consumer left: the residency-read
 *     scanner moved to the TS 7.1 standalone parser APIs
 *     (`typescript/sync` and `typescript/ast`) in the #2550 interim step.
 *   - `@typescript/native` is the native TS 7 compiler at 7.1 or newer,
 *     and it provides the `tsc` binary, so `npx tsc --noEmit` typechecks
 *     with TS 7. The 7.1 floor matters: the standalone parser APIs the
 *     scanner imports do not exist in 7.0.
 *
 * Each half is pinned here because a drift in either direction fails
 * quietly somewhere else: the alias drifting to real TS 7 breaks lint,
 * because typescript-eslint (upstream typescript-eslint#13496) and
 * eslint-config-next 16.5.3 still require `typescript <6.1.0`, while the
 * native package drifting below 7.1 breaks the residency scanner's
 * parser imports and silently drops the repo back onto the TS 6 compiler
 * for typechecking.
 *
 * When typescript-eslint and eslint-config-next support TS 7, flip
 * `typescript` back to real TypeScript, drop `@typescript/native`, and
 * delete this file in the same PR. Issue #2550 tracks that final flip.
 * See docs/DEPENDENCY-OVERRIDES.md for the full note.
 */

const ROOT = join(__dirname, "..");

type Lockfile = {
  packages?: Record<string, { version?: string }>;
};

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

describe("TypeScript 7 side-by-side setup", () => {
  it("pins the typescript package to the TS 6 API alias", () => {
    const pkg = readJson<{ devDependencies?: Record<string, string> }>(
      join(ROOT, "package.json")
    );
    const spec = pkg.devDependencies?.["typescript"];
    expect(spec, "typescript must stay the TS 6 compat alias").toMatch(
      /^npm:@typescript\/typescript6@\^6\./
    );
  });

  it("pins the native TS 7 compiler under @typescript/native", () => {
    const pkg = readJson<{ devDependencies?: Record<string, string> }>(
      join(ROOT, "package.json")
    );
    const spec = pkg.devDependencies?.["@typescript/native"];
    expect(
      spec,
      "@typescript/native must stay the TS 7.1+ compiler (standalone parser APIs)"
    ).toMatch(/^npm:typescript@\^7\.([1-9]|\d{2,})\./);
  });

  it("locks the typescript package to 6.x and the native package to 7.x", () => {
    const lock = readJson<Lockfile>(join(ROOT, "package-lock.json"));
    const apiVersion = lock.packages?.["node_modules/typescript"]?.version;
    expect(apiVersion, "locked typescript must be the 6.x API").toMatch(/^6\./);
    const nativeVersion =
      lock.packages?.["node_modules/@typescript/native"]?.version;
    expect(
      nativeVersion,
      "locked @typescript/native must be 7.1+ (standalone parser APIs)"
    ).toMatch(/^7\.([1-9]|\d{2,})\./);
  });

  it("imports the TS 6 compiler API through the typescript package", () => {
    expect(
      ts.version,
      "the imported typescript package must be the 6.x API"
    ).toMatch(/^6\./);
    expect(typeof ts.createSourceFile).toBe("function");
    expect(typeof ts.ScriptTarget.Latest).toBe("number");
    expect(typeof ts.isFunctionDeclaration).toBe("function");
  });

  it("runs tsc from the native TS 7 package", () => {
    const tscPath = realpathSync(join(ROOT, "node_modules", ".bin", "tsc"));
    expect(
      tscPath,
      "node_modules/.bin/tsc must resolve into @typescript/native"
    ).toContain("@typescript/native");
  });

  it("keeps the typescript-estree nightly out of the lockfile", () => {
    const lock = readJson<Lockfile>(join(ROOT, "package-lock.json"));
    expect(
      lock.packages?.[
        "node_modules/eslint-config-next/node_modules/@typescript/native"
      ],
      "the 7.1.0-dev nightly must not come back: typescript-estree 8.61.1 " +
        "does not declare the optional @typescript/native peer that pulled it in"
    ).toBeUndefined();
  });

  it("does not install the typescript-estree nightly", () => {
    expect(
      existsSync(
        join(
          ROOT,
          "node_modules",
          "eslint-config-next",
          "node_modules",
          "@typescript"
        )
      ),
      "npm ci must not install the nested @typescript nightly"
    ).toBe(false);
  });
});
