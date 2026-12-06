import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A server component must never call a function exported from a 'use client'
 * module: the function lives in the client bundle, so the server cannot
 * execute it. It happened with `membershipPackAddOnsDueTodayCents`, a pure
 * function defined in `src/lib/billing/membership-pack-addons.ts` that was
 * re-exported through the client component `MembershipPackAddOns.tsx` and
 * called from the server component `OrderSummaryCard.tsx`. The fix is to
 * import the function from the lib module directly and drop the re-export.
 *
 * Rendering a client component from a server component is fine, so
 * PascalCase imports are allowed. Type-only imports are erased at compile
 * time, so they are allowed too. What is forbidden is a lowercase (value)
 * import from a client module into a file with no 'use client' directive.
 */

const ROOT = join(__dirname, "..");
const SCAN_DIRS = [join(ROOT, "src/components"), join(ROOT, "src/app")];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

function isClientModule(source: string): boolean {
  return /^\s*["']use client["'];?/m.test(source);
}

function resolveImport(fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(ROOT, "src", spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec);
  else return null;
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx")
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

// Groups: 1 = `type` keyword, 2 = first brace list, 3 = default import,
// 4 = second brace list, 5 = module specifier.
const IMPORT_RE =
  /import\s*(type\s+)?(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))?\s*(?:,\s*\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g;

function valueImportsFromClientModules(file: string): string[] {
  const source = readFileSync(file, "utf8");
  if (isClientModule(source)) return [];
  const found: string[] = [];
  let match: RegExpExecArray | null;
  IMPORT_RE.lastIndex = 0;
  while ((match = IMPORT_RE.exec(source))) {
    // `import type ...` is erased at compile time: no runtime value crosses.
    if (match[1]) continue;
    const spec = match[5];
    const target = spec ? resolveImport(file, spec) : null;
    if (!target || !isClientModule(readFileSync(target, "utf8"))) continue;
    const named = [match[2], match[4]].filter(Boolean).join(",");
    for (const raw of named.split(",")) {
      const trimmed = raw.trim();
      // Inline `type X` bindings are also erased: skip them.
      if (trimmed.startsWith("type ")) continue;
      const name = trimmed.split(/\s+as\s+/).pop() ?? "";
      if (name && /^[a-z]/.test(name)) {
        found.push(`${name} from ${spec}`);
      }
    }
  }
  return found;
}

describe("server components never call functions from 'use client' modules", () => {
  it("finds no value import from a client module in a server file", () => {
    const violations: string[] = [];
    for (const file of SCAN_DIRS.flatMap((dir) => walk(dir))) {
      for (const violation of valueImportsFromClientModules(file)) {
        violations.push(`${file.replace(`${ROOT}/`, "")}: ${violation}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
