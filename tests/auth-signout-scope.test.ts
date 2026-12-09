import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `supabase.auth.signOut()` with no argument uses scope `global`, which
 * revokes every refresh token for the login, including OAuth grants issued
 * by Supabase Auth's own OAuth server. Every call has to pass a scope.
 */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
      continue;
    }
    if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

describe("auth.signOut scope", () => {
  it("never calls auth.signOut with the default global scope", () => {
    // A bare call, or an empty options object, is scope global. A call that
    // passes `scope` (local, global, or others) is an explicit choice.
    const bare = /\.auth\.signOut\(\s*(?:\{\s*\})?\s*\)/;
    const offenders: string[] = [];
    for (const file of sourceFiles(join(__dirname, "../src"))) {
      const text = readFileSync(file, "utf8");
      if (bare.test(text)) offenders.push(file.slice(file.indexOf("/src/") + 1));
    }
    expect(offenders).toEqual([]);
  });
});
