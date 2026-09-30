import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * npm forbids a literal `overrides` spec for a package you also depend on
 * directly unless the two strings match exactly. Dependabot rewrites the
 * override to the new exact version and leaves the direct range alone, so
 * the updater job on main fails with:
 *
 *   Override for postcss@8.5.26 conflicts with direct dependency.
 *
 * That is what happened on 2026-09-05 for postcss, axios, and sharp. The
 * documented npm idiom is `"foo": "$foo"`: nested copies follow the direct
 * pin, and Dependabot only has to bump the direct entry.
 *
 * Literal overrides remain correct for packages that are NOT direct deps
 * (the orphaned safety pins, and every sub-tree pin today).
 */

const ROOT = join(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "coverage", "dist"]);

type Pkg = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
};

function walkPackageJson(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkPackageJson(full, out);
    } else if (name === "package.json") {
      out.push(full);
    }
  }
}

function loadPkg(path: string): Pkg {
  return JSON.parse(readFileSync(path, "utf8")) as Pkg;
}

function directNames(pkg: Pkg): Set<string> {
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
}

describe("package.json overrides vs direct dependencies", () => {
  const files: string[] = [];
  walkPackageJson(ROOT, files);

  it("finds the root package.json and at least the known sub-trees", () => {
    const rel = files.map((f) => f.slice(ROOT.length + 1));
    expect(rel).toContain("package.json");
    expect(rel).toContain("vps/aiflow-render/package.json");
    expect(rel).toContain("cloudflare/email-worker/package.json");
    expect(rel).toContain("zapier/package.json");
  });

  it("uses $name for every override that is also a direct dependency", () => {
    const violations: string[] = [];
    for (const file of files) {
      const pkg = loadPkg(file);
      const overrides = pkg.overrides;
      if (!overrides) continue;
      const direct = directNames(pkg);
      const rel = file.slice(ROOT.length + 1);
      for (const [name, spec] of Object.entries(overrides)) {
        if (!direct.has(name)) continue;
        if (spec === `$${name}`) continue;
        violations.push(
          `${rel}: override "${name}" is ${JSON.stringify(spec)} but ${name} is also a direct dependency. Use "$${name}" so Dependabot can bump the direct pin without EOVERRIDE.`
        );
      }
    }
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("documents every root override in docs/DEPENDENCY-OVERRIDES.md", () => {
    const pkg = loadPkg(join(ROOT, "package.json"));
    const docs = readFileSync(join(ROOT, "docs/DEPENDENCY-OVERRIDES.md"), "utf8");
    const missing = Object.keys(pkg.overrides ?? {}).filter((name) => !docs.includes(name));
    expect(missing, `root overrides missing from docs/DEPENDENCY-OVERRIDES.md: ${missing.join(", ")}`).toEqual([]);
  });

  it("resolves js-yaml to the GHSA-2883-xcg3-v3hh patched floor", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const yaml = lock.packages?.["node_modules/js-yaml"];
    expect(yaml, "js-yaml must be in the root lockfile").toBeTruthy();
    const [maj, min, pat] = (yaml!.version ?? "0.0.0").split(".").map(Number);
    const atLeast432 =
      maj > 4 || (maj === 4 && (min > 3 || (min === 3 && pat >= 2)));
    expect(
      atLeast432,
      `js-yaml@${yaml!.version} is below 4.3.2 (GHSA-2883-xcg3-v3hh / CVE-2026-84375)`
    ).toBe(true);
  });

  it("resolves zapier and aiflow-render past the Sep 2026 audit floors", () => {
    // audit (zapier) fails the whole Dependabot queue when these copies lag.
    // ip-address is moderate, so the high+ gate does not catch it; the
    // lockfile assertion is what keeps alerts 69/70 from coming back on 10.4.0.
    const floors: { file: string; pkg: string; min: [number, number, number] }[] = [
      { file: "zapier/package-lock.json", pkg: "brace-expansion", min: [5, 0, 12] },
      { file: "zapier/package-lock.json", pkg: "undici", min: [6, 28, 1] },
      { file: "zapier/package-lock.json", pkg: "ip-address", min: [10, 7, 1] },
      { file: "vps/aiflow-render/package-lock.json", pkg: "ip-address", min: [10, 7, 1] },
    ];
    for (const { file, pkg, min } of floors) {
      const lock = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as {
        packages?: Record<string, { version?: string }>;
      };
      const version = lock.packages?.[`node_modules/${pkg}`]?.version ?? "0.0.0";
      const parts = version.split(".").map(Number);
      const ok =
        parts[0] > min[0] ||
        (parts[0] === min[0] &&
          (parts[1] > min[1] || (parts[1] === min[1] && parts[2] >= min[2])));
      expect(ok, `${file} ${pkg}@${version} is below ${min.join(".")}`).toBe(true);
    }
    const zapierLock = JSON.parse(readFileSync(join(ROOT, "zapier/package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const undiciMajor = Number(
      (zapierLock.packages?.["node_modules/undici"]?.version ?? "0").split(".")[0]
    );
    expect(undiciMajor, "zapier undici must stay on the 6.x line node-gyp asks for").toBe(6);
  });

  it("resolves next to the 16.3.8 security floor", () => {
    // 16.3.6 fixes GHSA-vcvr-r3jv-pc5j (next/og RCE). 16.3.8 also fixes
    // GHSA-cjq9-62q9-8jv4 (high, image optimization SSRF).
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const version = lock.packages?.["node_modules/next"]?.version ?? "0.0.0";
    const [maj, min, pat] = version.split(".").map(Number);
    const atLeast =
      maj > 16 || (maj === 16 && (min > 3 || (min === 3 && pat >= 8)));
    expect(
      atLeast,
      `next@${version} is below 16.3.8 (GHSA-vcvr-r3jv-pc5j and GHSA-cjq9-62q9-8jv4)`
    ).toBe(true);
  });

  it("resolves image-size to the GHSA-5p2g-fcmc-qvqq patched floor", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const imageSize = lock.packages?.["node_modules/image-size"];
    expect(imageSize, "image-size must be in the root lockfile").toBeTruthy();
    const [maj, min, pat] = (imageSize!.version ?? "0.0.0").split(".").map(Number);
    const atLeast203 =
      maj > 2 || (maj === 2 && (min > 0 || (min === 0 && pat >= 3)));
    expect(
      atLeast203,
      `image-size@${imageSize!.version} is below 2.0.3 (GHSA-5p2g-fcmc-qvqq / CVE-2025-71329 and GHSA-w3rx-r6r6-pgpr). pptxgenjs stays on ^1.2.1, so the root override is what keeps this copy patched.`
    ).toBe(true);
  });
});
