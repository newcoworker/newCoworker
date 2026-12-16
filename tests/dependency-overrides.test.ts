import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
    // The private-repo mount leaves dangling symlinks (.cursor/memory,
    // docs/tenants, tests/fixtures) when the submodule is absent; statSync
    // throws on those, and they hold no package.json, so skip them.
    if (!existsSync(full)) continue;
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

function versionAtLeast(version: string, floor: string): boolean {
  const left = version.split(".").map(Number);
  const right = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

function lockedVersions(lockPath: string, name: string): string[] {
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  const suffix = `node_modules/${name}`;
  const versions: string[] = [];
  for (const [key, pkg] of Object.entries(lock.packages ?? {})) {
    if ((key === suffix || key.endsWith(`/${suffix}`)) && pkg.version) versions.push(pkg.version);
  }
  return versions;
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

  it("js-yaml is gone from the root tree now that ESLint 10 dropped @eslint/eslintrc", () => {
    // GHSA-2883-xcg3-v3hh / CVE-2026-84375 (high): the vulnerable copy
    // reached us only through eslint -> @eslint/eslintrc 3.3.6 -> js-yaml.
    // ESLint 10 removed the eslintrc system entirely, so no tree requests
    // js-yaml any more and the override in package.json is an inert safety
    // pin. If a future dependency reintroduces js-yaml, the override pins it
    // to the patched 4.3.2 floor and this test must go back to asserting
    // that floor.
    const versions = lockedVersions(join(ROOT, "package-lock.json"), "js-yaml");
    expect(
      versions,
      `js-yaml@${versions.join(", ")} is back in the root lockfile; restore the 4.3.2 floor assertion`
    ).toEqual([]);
  });

  it("keeps ip-address, brace-expansion, and undici on the Sep 2026 patched floors", () => {
    // Dependabot alerts #69 and #70 are ip-address <=10.5.0 in zapier/ and
    // vps/aiflow-render/. 10.5.1 is not enough: GHSA-j6r3-76f7-8jcv and
    // GHSA-h3mg-xc3c-68pw cover <=10.7.0. The zapier audit job (high+) is
    // brace-expansion <5.0.12 and undici <6.29.1, which is what blocks the
    // open Dependabot PRs. Root brace-expansion 1.x is outside that range.
    // undici 6.29.0 is still inside GHSA-xjj6-f33q-929c (fixed in 6.29.1).
    // zapier-platform-cli 19.4.0 removed Yeoman, and with it the socks and
    // node-gyp chains that pulled ip-address and undici into zapier/, so
    // neither resolves there any more and their zapier overrides were
    // dropped. A package absent from a lockfile counts as safe; the floor
    // is still enforced wherever the package does resolve.
    const floors: { dir: string; name: string; floor: string }[] = [
      { dir: "zapier", name: "ip-address", floor: "10.7.1" },
      { dir: "vps/aiflow-render", name: "ip-address", floor: "10.7.1" },
      { dir: "zapier", name: "undici", floor: "6.29.1" },
      { dir: "zapier", name: "brace-expansion", floor: "5.0.12" }
    ];
    const behind: string[] = [];
    let resolved = 0;
    for (const { dir, name, floor } of floors) {
      const versions = lockedVersions(join(ROOT, dir, "package-lock.json"), name);
      resolved += versions.length;
      for (const version of versions) {
        if (!versionAtLeast(version, floor)) behind.push(`${dir} ${name}@${version} < ${floor}`);
      }
    }
    expect(resolved, "no floor entry resolves anywhere; this test is vacuous").toBeGreaterThan(0);
    for (const dir of [".", "zapier"]) {
      const lockPath = dir === "." ? join(ROOT, "package-lock.json") : join(ROOT, dir, "package-lock.json");
      for (const version of lockedVersions(lockPath, "brace-expansion")) {
        if (versionAtLeast(version, "4.0.0") && !versionAtLeast(version, "5.0.12")) {
          behind.push(`${dir} brace-expansion@${version} is inside >=4.0.0 <5.0.12`);
        }
      }
    }
    expect(behind, behind.join("\n")).toEqual([]);
  });

  it("resolves next at or above the Sep 30 2026 security release", () => {
    // GHSA-vcvr-r3jv-pc5j (critical, next/og ImageResponse RCE) is fixed in
    // 16.3.6. 16.3.8, published the same day as this floor, also fixes
    // GHSA-cjq9-62q9-8jv4 (high, image optimization SSRF) and five medium
    // cache and metadata advisories. The direct range is ^16.3.8 so a
    // lockfile regen cannot land back on 16.3.5. Later patch and minor
    // bumps stay legal as long as every locked copy stays on that floor.
    const versions = lockedVersions(join(ROOT, "package-lock.json"), "next");
    expect(versions.length, "next must be in the root lockfile").toBeGreaterThan(0);
    for (const version of versions) {
      expect(versionAtLeast(version, "16.3.8"), `next@${version} is below 16.3.8`).toBe(true);
    }
  });

  it("keeps the Dec 2026 high advisory floors", () => {
    // Published 2026-12-01 and failing the audit matrix on 2026-12-02:
    // cross-spawn GHSA-ghv9-86vm-4v8m (>=7.0.0 <7.1.0), minimatch
    // GHSA-cf2h-pxjq-68xw (>=11.0.0 <=11.0.6, fixed in 11.0.7; 11.0.8 also
    // clears the two medium advisories that still include 11.0.7), ws
    // GHSA-37g9-w4hg-h9qr (>=8.0.0 <8.23.0). Root audit omits dev, but the
    // same copies sit in the root dev tree (eslint, happy-dom) and the
    // floors apply there too. The zapier cross-spawn copy left with the
    // Yeoman tree in zapier-platform-cli 19.4.0; a package absent from a
    // lockfile counts as safe, and the floor is still enforced wherever
    // the package does resolve.
    const floors: { dir: string; name: string; floor: string }[] = [
      { dir: ".", name: "cross-spawn", floor: "7.1.0" },
      { dir: ".", name: "minimatch", floor: "11.0.8" },
      { dir: ".", name: "ws", floor: "8.23.0" },
      { dir: "zapier", name: "cross-spawn", floor: "7.1.0" },
      { dir: "zapier", name: "minimatch", floor: "11.0.8" },
      { dir: "cloudflare/email-worker", name: "ws", floor: "8.23.0" },
      { dir: "vps/voice-bridge", name: "ws", floor: "8.23.0" }
    ];
    const behind: string[] = [];
    let resolved = 0;
    for (const { dir, name, floor } of floors) {
      const lockPath = dir === "." ? join(ROOT, "package-lock.json") : join(ROOT, dir, "package-lock.json");
      const versions = lockedVersions(lockPath, name);
      resolved += versions.length;
      for (const version of versions) {
        if (!versionAtLeast(version, floor)) behind.push(`${dir} ${name}@${version} < ${floor}`);
      }
    }
    expect(resolved, "no floor entry resolves anywhere; this test is vacuous").toBeGreaterThan(0);
    const zapier = loadPkg(join(ROOT, "zapier/package.json"));
    const rootPkg = loadPkg(join(ROOT, "package.json"));
    const email = loadPkg(join(ROOT, "cloudflare/email-worker/package.json"));
    expect(zapier.overrides?.minimatch).toBe("^11.0.8");
    expect(rootPkg.overrides?.minimatch).toBe("^11.0.8");
    expect(email.overrides?.ws).toBe("^8.23.0");
    expect(behind, behind.join("\n")).toEqual([]);
  });

  it("pins every tar copy at 8.0.2, the first release outside the Dec 2 advisories", () => {
    // npm audit on 2026-12-02 reported 13 high advisories against zapier
    // tar 7.5.21 (published that morning, before #2374 merged). Eleven
    // are fixed in 8.0.0. GHSA-ph3c-p786-j4rp is fixed in 7.5.24, which
    // is still inside the rest. GHSA-7c32-79xj-j3jp is fixed in 8.0.2.
    // npm audit is still high at 8.0.0 and 8.0.1, and clean at 8.0.2.
    // zapier-platform-cli 19.4.0 removed Yeoman, and with it the pacote
    // and node-gyp parents, so no lockfile resolves tar any more and the
    // zapier exact pin was dropped with the other dead overrides. The
    // assertion stays: any tar copy that reappears in any lockfile must
    // be exactly 8.0.2, which forces the pin back before a vulnerable
    // or later-major copy can land.
    const locks: string[] = [];
    function walk(dir: string): void {
      for (const name of readdirSync(dir)) {
        if (SKIP_DIRS.has(name)) continue;
        const full = join(dir, name);
        // Dangling symlinks (the private-repo mount when the submodule is
        // absent) throw on statSync; they hold no lockfile, so skip them.
        if (!existsSync(full)) continue;
        if (statSync(full).isDirectory()) walk(full);
        else if (name === "package-lock.json") locks.push(full);
      }
    }
    walk(ROOT);
    const behind: string[] = [];
    for (const lockPath of locks) {
      const rel = lockPath.slice(ROOT.length + 1);
      for (const version of lockedVersions(lockPath, "tar")) {
        if (version !== "8.0.2") behind.push(`${rel} tar@${version} is not the pinned 8.0.2`);
      }
    }
    expect(behind, behind.join("\n")).toEqual([]);
  });

  it("resolves the email-worker sharp copy to the librsvg patched floor", () => {
    // GHSA-wq5f-xc86-pv6w (CVE-2026-96889) is sharp <0.35.5. miniflare pins
    // 0.35.4 exactly, and the email-worker override is what moves that copy.
    const versions = lockedVersions(
      join(ROOT, "cloudflare/email-worker/package-lock.json"),
      "sharp"
    );
    expect(versions.length, "email-worker lockfile has no sharp").toBeGreaterThan(0);
    for (const version of versions) {
      expect(
        versionAtLeast(version, "0.35.5"),
        `cloudflare/email-worker sharp@${version} is below 0.35.5 (GHSA-wq5f-xc86-pv6w)`
      ).toBe(true);
    }
  });

  it("keeps argparse on 2.x so mammoth cannot pull sprintf-js", () => {
    // Dependabot alert #76: GHSA-hp3w-g68c-fv3c, sprintf-js <=1.1.3, and
    // 1.1.3 is the newest release. mammoth@1.13.0 (the current release)
    // depends on argparse ~1.0.3, which depends on sprintf-js ~1.0.2.
    // argparse 2.0.1 has no sprintf-js. argparse 3 dropped the camelCase
    // aliases bin/mammoth still calls, so the override stays on 2.x.
    const versions = lockedVersions(join(ROOT, "package-lock.json"), "argparse");
    expect(versions.length, "argparse must be in the root lockfile").toBeGreaterThan(0);
    const behind: string[] = [];
    for (const version of versions) {
      const major = Number(version.split(".")[0]);
      if (major !== 2 || !versionAtLeast(version, "2.0.1")) {
        behind.push(`argparse@${version} is outside the 2.x line that drops sprintf-js`);
      }
    }
    expect(behind, behind.join("\n")).toEqual([]);
    const sprintf = lockedVersions(join(ROOT, "package-lock.json"), "sprintf-js");
    expect(
      sprintf,
      `sprintf-js@${sprintf.join(", ")} is inside GHSA-hp3w-g68c-fv3c (<=1.1.3, no patched release)`
    ).toEqual([]);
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
