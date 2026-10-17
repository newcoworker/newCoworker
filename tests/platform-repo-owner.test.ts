import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The platform repo moved from the personal owner to the org. Fresh-box
 * bootstrap, the on-box fallback clone, and the voice-bridge redeploy all
 * embed a default URL. A leftover personal-owner URL clones a repo that is
 * not this one.
 */
const ROOT = join(__dirname, "..");

const CLONE_DEFAULTS = [
  "vps/scripts/bootstrap.sh",
  "vps/scripts/deploy-client.sh",
  "scripts/redeploy-voice-bridge.ts"
];

describe("platform repo owner", () => {
  it("clone defaults use the org repo, not the old personal owner", () => {
    for (const rel of CLONE_DEFAULTS) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(text, rel).not.toContain("github.com/brianlane/newCoworker"); // pragma: allowlist secret
      expect(text, rel).toContain("https://github.com/newcoworker/newCoworker.git"); // pragma: allowlist secret
    }
  });

  it("the server-side tarball uses the same org repo", () => {
    const text = readFileSync(join(ROOT, "src/lib/hostinger/repo-archive.ts"), "utf8");
    expect(text).not.toContain("brianlane/newCoworker"); // pragma: allowlist secret
    expect(text).toContain("https://api.github.com/repos/newcoworker/newCoworker/tarball/main"); // pragma: allowlist secret
  });
});
