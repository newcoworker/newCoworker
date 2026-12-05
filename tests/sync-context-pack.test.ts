import { execSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/sync-context-pack.sh pulls the .nc-private submodule (the private
 * repo) on session start. Two Bugbot threads on PR #2464 found it could
 * abandon unpushed submodule commits and lie about leaving the submodule
 * as-is:
 *
 * - c7ACeOT (High): the default `git submodule update --init` moves HEAD
 *   back to the pinned commit, and the pull path's `git checkout main`
 *   abandons anything that existed only on a detached HEAD. A detached
 *   HEAD is the normal .nc-private checkout, so unpushed work there is
 *   easy to lose.
 * - c7ACeOU (Medium): with NC_PRIVATE_PULL=1, `git checkout main` runs
 *   before `git pull --ff-only`. If local main is behind origin/main,
 *   that rewinds the submodule off the pinned commit and dirties the
 *   public gitlink, and if the pull then fails the error says the
 *   submodule was left as-is even though HEAD already moved.
 *
 * These tests build a throwaway private origin and a throwaway public
 * checkout with a real submodule, then run the script against them. The
 * origin is a local path, so the tests never touch the network.
 */

const SCRIPT = join(__dirname, "..", "scripts", "sync-context-pack.sh");
const REAL_GIT = execSync("command -v git", { encoding: "utf8" }).trim();

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  const r = spawnSync(REAL_GIT, ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout;
}

type Fixture = {
  base: string;
  pub: string;
  origin: string;
  O: string;
  A: string;
  C: string;
  B?: string;
};

/**
 * Origin has three linear commits on main: O (oldest), A (the pin), C
 * (newest). The public checkout has .nc-private as a submodule, checked
 * out detached at the pin A. `localMain` moves the submodule's local main
 * branch; `detachedCommit` adds an unpushed commit on the detached HEAD.
 */
function makeFixture(opts: {
  detachedCommit?: boolean;
  localMain?: "O" | "A" | "C" | "diverged" | "absent";
  headOnMain?: boolean;
} = {}): Fixture {
  const base = mkdtempSync(join(tmpdir(), "sync-context-pack-"));
  sandboxes.push(base);
  const origin = join(base, "origin");
  mkdirSync(origin);
  git(origin, ["init", "-q", "-b", "main"]);
  writeFileSync(join(origin, "f.txt"), "zero\n");
  git(origin, ["add", "f.txt"]);
  git(origin, ["commit", "-qm", "O"]);
  const O = git(origin, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(origin, "f.txt"), "one\n");
  git(origin, ["add", "f.txt"]);
  git(origin, ["commit", "-qm", "A"]);
  const A = git(origin, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(origin, "f.txt"), "two\n");
  git(origin, ["add", "f.txt"]);
  git(origin, ["commit", "-qm", "C"]);
  const C = git(origin, ["rev-parse", "HEAD"]).trim();

  const pub = join(base, "pub");
  mkdirSync(pub);
  git(pub, ["init", "-q", "-b", "main"]);
  git(pub, ["submodule", "add", "-q", origin, ".nc-private"]);
  git(pub, ["-C", ".nc-private", "checkout", "-q", A]);

  const localMain = opts.localMain ?? "C";
  if (localMain === "absent") {
    git(pub, ["-C", ".nc-private", "branch", "-D", "main"]);
  } else if (localMain === "diverged") {
    git(pub, ["-C", ".nc-private", "checkout", "-q", "main"]);
    writeFileSync(join(pub, ".nc-private", "local.txt"), "local\n");
    git(pub, ["-C", ".nc-private", "add", "local.txt"]);
    git(pub, ["-C", ".nc-private", "commit", "-qm", "local divergent commit"]);
    git(pub, ["-C", ".nc-private", "checkout", "-q", A]);
  } else {
    const sha = localMain === "O" ? O : localMain === "A" ? A : C;
    git(pub, ["-C", ".nc-private", "branch", "-f", "main", sha]);
  }

  // Record the pin (A) in the public repo BEFORE making any local
  // submodule commits: in a real checkout the gitlink records the pin,
  // and local work happens on top of it afterwards. Committing the
  // gitlink after the detached commit would record the unpushed commit
  // itself as the pin, which the guard must not treat as safe.
  git(pub, ["add", ".gitmodules", ".nc-private"]);
  git(pub, ["commit", "-qm", "add submodule pinned at A"]);

  let B: string | undefined;
  if (opts.detachedCommit) {
    writeFileSync(join(pub, ".nc-private", "secret.txt"), "secret\n");
    git(pub, ["-C", ".nc-private", "add", "secret.txt"]);
    git(pub, ["-C", ".nc-private", "commit", "-qm", "unpushed detached commit"]);
    B = git(pub, ["-C", ".nc-private", "rev-parse", "HEAD"]).trim();
  }
  if (opts.headOnMain) {
    git(pub, ["-C", ".nc-private", "checkout", "-q", "main"]);
  }

  return { base, pub, origin, O, A, C, B };
}

function subHead(pub: string): string {
  return spawnSync(REAL_GIT, ["-C", join(pub, ".nc-private"), "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
}

function pubHead(pub: string): string {
  return spawnSync(REAL_GIT, ["-C", pub, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
}

function deinitSubmodule(pub: string): void {
  // Leaves .nc-private as an empty directory, the state a fresh clone or
  // `git worktree add` leaves it in.
  git(pub, ["submodule", "deinit", "-q", "-f", ".nc-private"]);
}

function subBranch(pub: string): string {
  return spawnSync(REAL_GIT, ["-C", join(pub, ".nc-private"), "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
}

function gitlinkDirty(pub: string): boolean {
  const out = spawnSync(REAL_GIT, ["-C", pub, "status", "--short", ".nc-private"], {
    encoding: "utf8",
  }).stdout.trim();
  return out.length > 0;
}

/** A stub `git` that fails `git pull` and delegates everything else. */
function makePullStub(base: string): string {
  const dir = join(base, "stubbin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "git"),
    `#!/usr/bin/env bash\nif [ "$1" = "pull" ]; then echo "stub git: pull disabled for test" >&2; exit 1; fi\nexec "${REAL_GIT}" "$@"\n`,
  );
  chmodSync(join(dir, "git"), 0o755);
  return dir;
}

function runSync(
  pub: string,
  opts: { pull?: boolean; stubPull?: boolean } = {},
): { output: string; status: number | null } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
    CLAUDE_PROJECT_DIR: "",
  };
  if (opts.pull) env.NC_PRIVATE_PULL = "1";
  else delete env.NC_PRIVATE_PULL;
  if (opts.stubPull) {
    const stubDir = makePullStub(join(pub, ".."));
    env.PATH = `${stubDir}:${process.env.PATH ?? ""}`;
  }
  const r = spawnSync("bash", [SCRIPT], { cwd: pub, env, encoding: "utf8" });
  return { output: `${r.stdout ?? ""}${r.stderr ?? ""}`, status: r.status };
}

describe("sync-context-pack.sh submodule safety (PR #2464, c7ACeOT + c7ACeOU)", () => {
  it("default path leaves a clean detached HEAD at the pin alone", () => {
    const f = makeFixture();
    const r = runSync(f.pub);
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.A);
    expect(r.output).not.toContain("not on any remote branch");
  });

  it("default path skips the update when HEAD has commits not on any remote branch (c7ACeOT)", () => {
    const f = makeFixture({ detachedCommit: true });
    const r = runSync(f.pub);
    expect(r.status).toBe(0);
    // The detached commit must survive: the old script moved HEAD back
    // to the pin and left the commit reachable only from the reflog.
    expect(subHead(f.pub)).toBe(f.B);
    expect(r.output).toContain("not on any remote branch");
  });

  it("pull path skips when HEAD has commits not on any remote branch (c7ACeOT)", () => {
    const f = makeFixture({ detachedCommit: true });
    const r = runSync(f.pub, { pull: true });
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.B);
    expect(r.output).toContain("not on any remote branch");
  });

  it("pull path pulls latest main when the fast-forward is clean", () => {
    const f = makeFixture({ localMain: "A" });
    const r = runSync(f.pub, { pull: true });
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.C);
    expect(subBranch(f.pub)).toBe("main");
    expect(r.output).toContain("pulled latest main");
  });

  it("pull path does not strand HEAD on a behind local main when the pull fails (c7ACeOU)", () => {
    const f = makeFixture({ localMain: "O" });
    const r = runSync(f.pub, { pull: true, stubPull: true });
    expect(r.status).toBe(0);
    // The fix jumps straight to origin/main instead of checking out the
    // behind local main first and then pulling, so a failing pull cannot
    // strand HEAD on the behind branch while claiming the submodule was
    // left as-is.
    expect(subHead(f.pub)).toBe(f.C);
    expect(subBranch(f.pub)).toBe("main");
    expect(gitlinkDirty(f.pub)).toBe(true);
  });

  it("pull path leaves HEAD alone when local main has diverged", () => {
    const f = makeFixture({ localMain: "diverged" });
    const r = runSync(f.pub, { pull: true });
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.A);
    expect(r.output).toContain("unpushed commits");
  });

  it("pull path creates local main when it does not exist", () => {
    const f = makeFixture({ localMain: "absent" });
    const r = runSync(f.pub, { pull: true });
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.C);
    expect(subBranch(f.pub)).toBe("main");
  });

  it("default path skips when HEAD is on local main with unpushed commits", () => {
    const f = makeFixture({ localMain: "diverged", headOnMain: true });
    const r = runSync(f.pub);
    expect(r.status).toBe(0);
    // HEAD stays on local main instead of being moved to the pin.
    expect(subHead(f.pub)).not.toBe(f.A);
    expect(r.output).toContain("not on any remote branch");
  });

  it("default path populates an uninitialized submodule instead of guarding on the public repo (c7AC_G4)", () => {
    const f = makeFixture();
    deinitSubmodule(f.pub);
    const r = runSync(f.pub);
    expect(r.status).toBe(0);
    // The public checkout has unpushed commits, so the old guard fired
    // against the public repo and the submodule was never populated.
    expect(r.output).not.toContain("not on any remote branch");
    expect(subHead(f.pub)).toBe(f.A);
  });

  it("pull path initializes an uninitialized submodule and leaves the public checkout alone (c7AC_G7)", () => {
    const f = makeFixture({ localMain: "A" });
    deinitSubmodule(f.pub);
    const before = pubHead(f.pub);
    const r = runSync(f.pub, { pull: true });
    expect(r.status).toBe(0);
    expect(subHead(f.pub)).toBe(f.C);
    expect(subBranch(f.pub)).toBe("main");
    expect(pubHead(f.pub)).toBe(before);
    expect(r.output).toContain("pulled latest main");
  });

  it("default path does not treat the recorded pin as unpushed work after a pin bump (c7ADDwR)", () => {
    const f = makeFixture();
    // Bump the pin to C (as a pointer-bump PR would) and leave the
    // submodule's origin/main stale at A: a pin bump fetches the SHA
    // without moving origin/main.
    git(f.pub, ["-C", ".nc-private", "checkout", "-q", f.C]);
    git(f.pub, ["add", ".nc-private"]);
    git(f.pub, ["commit", "-qm", "bump pin to C"]);
    git(f.pub, ["-C", ".nc-private", "update-ref", "refs/remotes/origin/main", f.A]);
    const r = runSync(f.pub);
    expect(r.status).toBe(0);
    expect(r.output).not.toContain("not on any remote branch");
    expect(subHead(f.pub)).toBe(f.C);
  });
});
