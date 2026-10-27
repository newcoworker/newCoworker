/**
 * Where a chat-worker redeploy gets its source.
 *
 * The boxes have no `.git` (full client deploys delete it) and the https
 * GitHub remote has no credentials. Asking them to `git fetch` fails with
 * exit 128 (`not a git repository`, or "could not read Username"). The old
 * remote script wrote that fetch as `git fetch && git reset`. Under
 * `set -e`, a failing command that is not the last command in an `&&` list
 * does not abort, so the script continued and rsynced whatever tree was
 * already on the box. A healthy rebuild of that old tree then exited 0.
 *
 * This module reads the named ref from the runner that already has the
 * private repo (a laptop checkout or a cloud agent) and packs
 * `vps/chat-worker` plus `vps/scripts/heartbeat.sh` at that commit. The box
 * receives the archive over SSH stdin. It does not fetch, and it does not
 * need a GitHub login. A ref the runner does not actually have is an error:
 * we never fall back to the box's existing tree. This module does not fetch.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CHAT_WORKER_CODE_MARKER,
  CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH,
  CHAT_WORKER_MARKER_FILE,
  CHAT_WORKER_TREE
} from "../src/lib/vps/update-worker-command.ts";

/** The ref the old on-box fetch requested. Still the default. */
const DEFAULT_CHAT_WORKER_REF = "origin/main";

const MARKER_PATH = `${CHAT_WORKER_TREE}/${CHAT_WORKER_MARKER_FILE}`;

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

export type ChatWorkerSource = {
  ref: string;
  commit: string;
  /**
   * Base64 of `git archive --format=tar <commit> vps/chat-worker vps/scripts/heartbeat.sh`.
   * No newlines.
   */
  archiveBase64: string;
  /**
   * True when the working tree's worker or heartbeat is not the committed
   * tree at `commit`. The archive is still that commit. Uncommitted edits
   * are not what gets built.
   */
  worktreeDiffers: boolean;
};

/** Repo root that contains this file's parent `debug/` directory. */
export function chatWorkerRepoRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url));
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

/** `--ref` from argv. Absent means `origin/main`. */
export function chatWorkerRefFromArgv(argv: readonly string[]): string {
  const i = argv.indexOf("--ref");
  if (i === -1) return DEFAULT_CHAT_WORKER_REF;
  const value = argv[i + 1];
  if (value === undefined || value === "" || value.startsWith("-")) {
    throw new Error(
      "--ref requires a git ref the runner already has (for example origin/main or a full commit sha)"
    );
  }
  assertLocalGitRef(value);
  return value;
}

export function runGit(repoRoot: string): GitRunner {
  return (args) => {
    const result = spawnSync("git", [...args], {
      cwd: repoRoot,
      maxBuffer: 16 * 1024 * 1024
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

function showPath(git: GitRunner, commit: string, filePath: string): string {
  const shown = git(["show", `${commit}:${filePath}`]);
  if (shown.status !== 0) {
    throw new Error(
      `ref ${commit} has no ${filePath}. Refusing to deploy. ${shown.stderr.trim()}`.trim()
    );
  }
  return shown.stdout.toString("utf8");
}

/**
 * Resolve `ref` in the runner's checkout and pack the chat worker plus the
 * heartbeat script at that commit. Throws when the ref is missing, the tree
 * has no worker source, the worker lacks its code marker, or the heartbeat
 * script is missing. Does not fetch.
 */
export function resolveChatWorkerSource(ref: string, git: GitRunner): ChatWorkerSource {
  assertLocalGitRef(ref);
  const parsed = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  if (parsed.status !== 0) {
    const detail = parsed.stderr.trim() || `git rev-parse exited ${parsed.status}`;
    throw new Error(
      `runner does not have git ref ${JSON.stringify(ref)} (${detail}). ` +
        "Refusing to deploy: the box would otherwise build whatever tree it already has."
    );
  }
  const commit = parsed.stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`git rev-parse for ${JSON.stringify(ref)} did not return a commit sha`);
  }

  const worker = showPath(git, commit, MARKER_PATH);
  if (!worker.includes(CHAT_WORKER_CODE_MARKER)) {
    throw new Error(
      `ref ${commit} ${MARKER_PATH} is missing its code marker (${CHAT_WORKER_CODE_MARKER}). Refusing to deploy.`
    );
  }

  const heartbeatKind = git(["cat-file", "-t", `${commit}:${CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH}`]);
  if (heartbeatKind.status !== 0 || heartbeatKind.stdout.toString("utf8").trim() !== "blob") {
    const detail = heartbeatKind.stderr.trim() || heartbeatKind.stdout.toString("utf8").trim();
    throw new Error(
      `ref ${commit} has no ${CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH} blob. Refusing to deploy. ${detail}`.trim()
    );
  }
  const heartbeat = showPath(git, commit, CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH);
  if (heartbeat.length === 0) {
    throw new Error(`ref ${commit} ${CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH} is empty. Refusing to deploy.`);
  }

  const archived = git([
    "archive",
    "--format=tar",
    commit,
    CHAT_WORKER_TREE,
    CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH
  ]);
  if (archived.status !== 0 || archived.stdout.length === 0) {
    const detail = archived.stderr.trim() || `exit ${archived.status}`;
    throw new Error(`git archive of ${CHAT_WORKER_TREE} at ${commit} failed: ${detail}`);
  }

  const diff = git([
    "diff",
    "--quiet",
    commit,
    "--",
    CHAT_WORKER_TREE,
    CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH
  ]);
  if (diff.status !== 0 && diff.status !== 1) {
    throw new Error(
      `could not compare the working tree to ${commit}: ${diff.stderr.trim() || `exit ${diff.status}`}`
    );
  }
  const untracked = git([
    "ls-files",
    "--others",
    "--exclude-standard",
    "--",
    CHAT_WORKER_TREE,
    CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH
  ]);
  if (untracked.status !== 0) {
    throw new Error(
      `could not list untracked files under ${CHAT_WORKER_TREE}: ${untracked.stderr.trim() || `exit ${untracked.status}`}`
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
