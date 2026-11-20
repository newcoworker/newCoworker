import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * postal-mime is imported by the root admin deploy code
 * (src/lib/admin/email-worker-deploy.ts) AND by the email worker itself
 * (cloudflare/email-worker/src/index.ts), and the two lockfiles must ship
 * the same version or the admin preview parses with a different parser
 * than the deployed worker. The root minor-and-patch group and the
 * email-worker group used to bump it alone (#2128/#2126, then #2279
 * root-only vs #2276 worker-only), and each half-bumped PR failed the pin
 * test until the other side landed, deadlocking automerge.
 *
 * The green path is the `postal-mime` group in .github/dependabot.yml,
 * with group-by: dependency-name across one npm entry covering both
 * directories, so one bump moves both locks together. This test is the
 * enforcement for that config and for human edits: a split bump goes red
 * here instead of in CI's install step. Dependabot forbids the same
 * directory in two entries, so the two trees share one entry; without
 * group-by the groups below would still open one PR per directory, and
 * only postal-mime is folded across both.
 */

const ROOT = join(__dirname, "..");

type Lock = {
  packages?: Record<string, { version?: string }>;
};

function rootAndWorkerNpmBlock(yml: string): string {
  const match =
    /package-ecosystem:\s*npm\n\s*directories:\n\s*- "\/"\n\s*- "\/cloudflare\/email-worker"\n[\s\S]*?(?=\n  - package-ecosystem:|\n*$)/.exec(
      yml
    );
  expect(
    match,
    'dependabot.yml must have one npm entry with directories ["/", "/cloudflare/email-worker"] so postal-mime can group across both trees'
  ).not.toBeNull();
  return match![0];
}

/**
 * Drop trailing blank or comment-only lines from a YAML slice, one line
 * at a time. A regex for this tripped CodeQL's inefficient-regex rule on
 * #2282 (nested quantifiers over `#` runs backtrack exponentially), so
 * the loop replaces it.
 */
function stripTrailingCommentLines(text: string): string {
  const lines = text.split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (last === undefined) break;
    const trimmed = last.trim();
    if (trimmed === "" || trimmed.startsWith("#")) lines.pop();
    else break;
  }
  return lines.join("\n");
}

function postalMimeGroupBody(yml: string): string {
  // The postal-mime group's own block only: cut at the next group key
  // (6-space `name:`). The old slice ran through minor-and-patch, so it
  // also covered the vitest group, and a `group-by` moved onto vitest kept
  // this guard green (Bugbot #2282). Group keys sit at 6 spaces; the
  // settings inside a group (group-by, patterns, update-types) at 8.
  const block = rootAndWorkerNpmBlock(yml);
  const groups = /groups:\n([\s\S]*?)(?:\n    ignore:|\n    [a-z]|\n  - |\n$)/.exec(block);
  expect(groups, "the shared npm entry must declare groups").not.toBeNull();
  const body = groups![1];
  const keys = [...body.matchAll(/^      ([a-z][a-z0-9-]*):/gm)];
  const postal = keys.find((key) => key[1] === "postal-mime");
  expect(postal, "groups must include a postal-mime: group").toBeDefined();
  const start = postal!.index!;
  const next = keys.find((key) => key.index! > start);
  // Drop the trailing comment run that introduces the next group, so the
  // slice is the postal-mime group's own settings only.
  return stripTrailingCommentLines(body.slice(start, next?.index));
}

describe("postal-mime stays on one version and one Dependabot PR", () => {
  const rootLock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as Lock;
  const workerLock = JSON.parse(
    readFileSync(join(ROOT, "cloudflare/email-worker/package-lock.json"), "utf8")
  ) as Lock;
  const yml = readFileSync(join(ROOT, ".github/dependabot.yml"), "utf8");

  it("locks postal-mime to the same version in both trees", () => {
    const rootVersion = rootLock.packages?.["node_modules/postal-mime"]?.version;
    const workerVersion = workerLock.packages?.["node_modules/postal-mime"]?.version;
    expect(rootVersion, "package-lock.json is missing node_modules/postal-mime").toBeDefined();
    expect(
      workerVersion,
      "cloudflare/email-worker/package-lock.json is missing node_modules/postal-mime"
    ).toBeDefined();
    expect(
      workerVersion,
      `postal-mime drifted: root lock ships ${rootVersion}, email worker lock ships ${workerVersion}. Bump both together (see the postal-mime group in .github/dependabot.yml).`
    ).toBe(rootVersion);
  });

  it("groups postal-mime across both directories in dependabot.yml", () => {
    const block = rootAndWorkerNpmBlock(yml);
    const groups = /groups:\n([\s\S]*?)(?:\n    ignore:|\n    [a-z]|\n  - |\n$)/.exec(block);
    expect(groups, "the shared npm entry must declare groups").not.toBeNull();
    const body = groups![1];
    const postalIdx = body.search(/^      postal-mime:/m);
    const catchAllIdx = body.search(/^      minor-and-patch:/m);
    expect(postalIdx, "groups must include a postal-mime: group").toBeGreaterThan(-1);
    expect(
      catchAllIdx,
      "groups must still include minor-and-patch for everything else"
    ).toBeGreaterThan(-1);
    expect(
      postalIdx,
      "the postal-mime group must sit above minor-and-patch so it wins the first-match assignment"
    ).toBeLessThan(catchAllIdx);
    const postalGroup = postalMimeGroupBody(yml);
    expect(postalGroup).toContain("group-by: dependency-name");
    expect(postalGroup).toContain('"postal-mime"');
    expect(
      /update-types:/.test(postalGroup),
      "the postal-mime group must not set update-types: a major has to move both trees together too"
    ).toBe(false);
    const catchAll = body.slice(catchAllIdx);
    expect(catchAll).toContain("exclude-patterns:");
    expect(catchAll).toContain('"postal-mime"');
  });

  it("does not let a setting on another group satisfy the postal-mime guard", () => {
    // Move group-by off postal-mime and onto the vitest group: the guard
    // must go red, because the postal-mime block itself no longer has it.
    // The pre-fix slice covered vitest too, so this tampered config passed.
    const tampered = yml
      .replace("      postal-mime:\n        group-by: dependency-name\n", "      postal-mime:\n")
      .replace(
        "      vitest:\n        patterns:\n",
        "      vitest:\n        group-by: dependency-name\n        patterns:\n"
      );
    expect(tampered, "the tampered fixture must actually move group-by").not.toBe(yml);
    expect(postalMimeGroupBody(tampered)).not.toContain("group-by: dependency-name");
  });
});
