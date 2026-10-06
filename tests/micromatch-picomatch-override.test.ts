import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const ROOT = join(__dirname, "..");

type Micromatch = {
  (list: string | string[], patterns: string | string[]): string[];
  isMatch: (str: string, patterns: string | string[]) => boolean;
  braces: (pattern: string, options?: { expand?: boolean; nodupes?: boolean; keepEscaping?: boolean }) => string[];
  scan: (pattern: string, options?: { parts?: boolean }) => { parts: string[] };
  makeRe: (pattern: string) => RegExp;
};

// The installed copy, not the source file. Requiring the source resolves
// brace-expansion from the repo root, where 1.x is hoisted for minimatch.
// The drop-in depends on brace-expansion 5, nested under node_modules/micromatch.
const micromatch = require("micromatch") as Micromatch;

function lockedPackageKeys(lockPath: string): string[] {
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    packages?: Record<string, unknown>;
  };
  return Object.keys(lock.packages ?? {});
}

describe("micromatch picomatch drop-in", () => {
  it("expands the brace patterns fast-glob walks", () => {
    const opts = { expand: true, nodupes: true, keepEscaping: true };
    expect(micromatch.braces("src/{a,b}/**", opts)).toEqual(["src/a/**", "src/b/**"]);
    expect(micromatch.braces("src/**/*.{js,ts}", opts).sort()).toEqual(
      ["src/**/*.js", "src/**/*.ts"].sort()
    );
    expect(micromatch.braces("{01..03}", opts)).toEqual(["01", "02", "03"]);
    expect(micromatch.braces("file-{a,b,a}.txt", opts)).toEqual(["file-a.txt", "file-b.txt"]);
    expect(micromatch.braces("foo/\\{a,b}/bar", opts)).toEqual(["foo/\\{a,b}/bar"]);
    expect(micromatch.braces("apps/*", opts)).toEqual(["apps/*"]);
  });

  it("matches workspace globs the way which-package-manager asks", () => {
    expect(micromatch.isMatch("packages/zapier", ["packages/*", "apps/*"])).toBe(true);
    expect(micromatch.isMatch("other/zapier", ["packages/*"])).toBe(false);
    expect(micromatch(["a.js", "a.txt", "b.js"], "*.js")).toEqual(["a.js", "b.js"]);
  });

  it("forwards scan and makeRe to picomatch 2", () => {
    const scanned = micromatch.scan("apps/*", { parts: true });
    expect(scanned.parts).toEqual(["apps", "*"]);
    // picomatch 2 returns an empty parts list for a pattern that is only a brace.
    // fast-glob substitutes the original pattern when that happens.
    expect(micromatch.scan("{01..03}", { parts: true }).parts).toEqual([]);
    expect(micromatch.makeRe("*.js").test("a.js")).toBe(true);
    expect(micromatch.makeRe("*.js").test("a.ts")).toBe(false);
  });

  it("does not stack-overflow on a deeply nested brace pattern", () => {
    const deep = `${"{".repeat(2000)}a${"}".repeat(2000)}`;
    expect(() => micromatch.braces(deep, { expand: true, nodupes: true, keepEscaping: true })).not.toThrow(
      RangeError
    );
  });
});

describe("braces is gone from the lockfiles Dependabot alerts on", () => {
  it.each(["package-lock.json", "zapier/package-lock.json"])("%s has no braces package", (rel) => {
    const keys = lockedPackageKeys(join(ROOT, rel));
    const hits = keys.filter((key) => key === "node_modules/braces" || key.endsWith("/node_modules/braces"));
    expect(hits, hits.join("\n")).toEqual([]);
    const brokenLinks = keys.filter(
      (key) =>
        key.includes("/overrides/micromatch-picomatch") ||
        (key.endsWith("/node_modules/micromatch") && key !== "node_modules/micromatch")
    );
    expect(brokenLinks, brokenLinks.join("\n")).toEqual([]);
  });

  it("keeps micromatch as a direct file dependency, not an override", () => {
    // A file: override is re-resolved relative to each parent. The nested
    // link is not on disk, and npm ls then reports the tree invalid.
    const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
      overrides?: Record<string, unknown>;
    };
    const zapierPkg = JSON.parse(readFileSync(join(ROOT, "zapier/package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
      overrides?: Record<string, unknown>;
    };
    expect(rootPkg.overrides?.micromatch).toBeUndefined();
    expect(zapierPkg.overrides?.micromatch).toBeUndefined();
    expect(rootPkg.devDependencies?.micromatch).toBe("file:overrides/micromatch-picomatch");
    expect(zapierPkg.devDependencies?.micromatch).toBe("file:../overrides/micromatch-picomatch");
    const fromDropIn = createRequire(require.resolve("micromatch"));
    const braceExpansion = fromDropIn("brace-expansion/package.json") as { version: string };
    expect(braceExpansion.version.startsWith("5.")).toBe(true);
  });

  it("fast-glob still expands a brace pattern through the drop-in", () => {
    const fastGlob = require("fast-glob") as {
      sync: (pattern: string, options: { cwd: string; onlyFiles: boolean }) => string[];
    };
    const dir = mkdtempSync(join(tmpdir(), "mm-brace-"));
    mkdirSync(join(dir, "a"), { recursive: true });
    mkdirSync(join(dir, "b"), { recursive: true });
    writeFileSync(join(dir, "a", "one.js"), "");
    writeFileSync(join(dir, "b", "two.js"), "");
    expect(fastGlob.sync("{a,b}/*.js", { cwd: dir, onlyFiles: true }).sort()).toEqual([
      "a/one.js",
      "b/two.js"
    ]);
    expect(() => require.resolve("braces")).toThrow();
  });
});
