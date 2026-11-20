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
    const postalGroup = body.slice(postalIdx, catchAllIdx);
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
});
