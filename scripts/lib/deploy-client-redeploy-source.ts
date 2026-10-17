/**
 * Where a full client redeploy gets its source.
 *
 * The boxes carry an https GitHub remote and no credentials. Asking them to
 * `git fetch` fails with "could not read Username for 'https://github.com'".
 * `scripts/redeploy-deploy-client.ts` used to do that fetch under
 * `set -euo pipefail`, so every box stopped before `deploy-client.sh` and
 * the data-api schema (contacts.phone_unreachable_at,
 * phone_unreachable_reason) never refreshed.
 *
 * This module reads the named ref from the runner that already has the
 * private repo and packs `vps/` at that commit. The box receives the archive
 * over SSH stdin, replaces `/opt/.../vps`, installs `deploy-client.sh`, and
 * runs the full deploy. It does not fetch, and it does not need a GitHub
 * login. A ref the runner does not actually have is an error: we never fall
 * back to the tree already on the box.
 *
 * `git archive` stamps every member with the commit time. `deploy-client.sh`
 * then `rsync -a` into each service directory. An archive packed with epoch
 * mtimes would let that rsync skip a same-size file whose bytes changed (the
 * in-process ustar packer records real mtimes for the same reason). Commit
 * timestamps move with the ref, so a new schema lands.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TREE_PREFIX = "vps";
const SCHEMA_PATH = "vps/data-api/schema.sql";
const DEPLOY_SCRIPT_PATH = "vps/scripts/deploy-client.sh";
const SCHEMA_MARKERS = ["phone_unreachable_at", "phone_unreachable_reason"] as const;

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

export type DeployClientSource = {
  ref: string;
  commit: string;
  /** Base64 of `git archive --format=tar <commit> vps`. No newlines. */
  archiveBase64: string;
  /**
   * True when the working tree's `vps/` is not the committed tree at
   * `commit`. The archive is still that commit. Uncommitted edits are not
   * what gets built.
   */
  worktreeDiffers: boolean;
};

/**
 * Repo root that contains this file's parent `scripts/` directory.
 *
 * `new URL("../..", import.meta.url)` is what Turbopack reports as a missing
 * module when this file is reached from an App Route. Resolve the path with
 * `path` instead, so a future import from `src/` does not fail the build.
 */
export function deployClientRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/**
 * Same shape as `assertSafeGitRef` in scripts/lib/redeploy-tenant-vps.ts.
 * The ref is an argv element to local git, not a remote shell string, but a
 * revision range or a leading dash is still the wrong tree.
 */
function assertLocalGitRef(ref: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    throw new Error(
      `unsafe git ref ${JSON.stringify(ref)}: must match /^[A-Za-z0-9._/-]+$/, not start with '-', and not contain '..'`
    );
  }
}

export function runGit(repoRoot: string): GitRunner {
  return (args) => {
    const result = spawnSync("git", [...args], {
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024
    });
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
    const stderrText = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : result.stderr
        ? String(result.stderr)
        : "";
    const spawnError = result.error ? result.error.message : "";
    return {
      status: result.status === null ? 1 : result.status,
      stdout,
      stderr: spawnError ? `${spawnError}\n${stderrText}` : stderrText
    };
  };
}

/**
 * Resolve `ref` in the runner's checkout and pack `vps/` at that commit.
 * Throws when the ref is missing, the tree has no deploy script, or the
 * data-api schema cannot record an unreachable phone. Does not fetch.
 */
export function resolveDeployClientSource(ref: string, git: GitRunner): DeployClientSource {
  assertLocalGitRef(ref);
  const parsed = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  if (parsed.status !== 0) {
    const detail = parsed.stderr.trim() || `git rev-parse exited ${parsed.status}`;
    throw new Error(
      `runner does not have git ref ${JSON.stringify(ref)} (${detail}). ` +
        "Refusing to deploy: the box would otherwise keep the tree it already has."
    );
  }
  const commit = parsed.stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`git rev-parse for ${JSON.stringify(ref)} did not return a commit sha`);
  }

  const schema = git(["show", `${commit}:${SCHEMA_PATH}`]);
  if (schema.status !== 0) {
    throw new Error(
      `ref ${commit} has no ${SCHEMA_PATH}. Refusing to deploy. ${schema.stderr.trim()}`.trim()
    );
  }
  const schemaText = schema.stdout.toString("utf8");
  for (const marker of SCHEMA_MARKERS) {
    if (!schemaText.includes(marker)) {
      throw new Error(
        `ref ${commit} ${SCHEMA_PATH} is missing ${marker}. Refusing to deploy a data-api schema that cannot record unreachable numbers.`
      );
    }
  }

  const deployScript = git(["show", `${commit}:${DEPLOY_SCRIPT_PATH}`]);
  if (deployScript.status !== 0) {
    throw new Error(
      `ref ${commit} has no ${DEPLOY_SCRIPT_PATH}. Refusing to deploy. ${deployScript.stderr.trim()}`.trim()
    );
  }

  const archived = git(["archive", "--format=tar", commit, TREE_PREFIX]);
  if (archived.status !== 0 || archived.stdout.length === 0) {
    const detail = archived.stderr.trim() || `exit ${archived.status}`;
    throw new Error(`git archive of ${TREE_PREFIX} at ${commit} failed: ${detail}`);
  }

  const diff = git(["diff", "--quiet", commit, "--", TREE_PREFIX]);
  if (diff.status !== 0 && diff.status !== 1) {
    throw new Error(
      `could not compare the working tree to ${commit}: ${diff.stderr.trim() || `exit ${diff.status}`}`
    );
  }
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", TREE_PREFIX]);
  if (untracked.status !== 0) {
    throw new Error(
      `could not list untracked files under ${TREE_PREFIX}: ${untracked.stderr.trim() || `exit ${untracked.status}`}`
    );
  }
  const worktreeDiffers = diff.status === 1 || untracked.stdout.toString("utf8").trim().length > 0;

  return {
    ref,
    commit,
    archiveBase64: archived.stdout.toString("base64"),
    worktreeDiffers
  };
}

