/**
 * Where an aiflow-render redeploy gets its source.
 *
 * Full client deploys delete `.git` from the staged repo on the box, and the
 * https GitHub remote has no credentials. `git fetch` on the box therefore
 * fails closed (`not a git repository`, or "could not read Username") before
 * any file is copied. The old script treated that fetch as the way to reach
 * origin/main, so a render redeploy could not land.
 *
 * This module packs `vps/aiflow-render` from a ref the runner already has and
 * sends that archive over SSH stdin. The box does not fetch and does not need
 * a GitHub login. A ref the runner does not have is an error: we never fall
 * back to the tree already on the box.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The ref the old on-box fetch requested. Still the default. */
const DEFAULT_AIFLOW_RENDER_REF = "origin/main";

const TREE_PREFIX = "vps/aiflow-render";
const ACTIONS_PATH = `${TREE_PREFIX}/actions.mjs`;
const SERVER_PATH = `${TREE_PREFIX}/server.mjs`;
const DISMISS_MARKER = "dismissReferralExchangeAnnouncements";
const CAPTURE_MARKER = "dismissAnnouncementsBeforeCapture";
const ARCHIVE_EOF = "AIFLOW_RENDER_ARCHIVE_EOF";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

export type AiflowRenderSource = {
  ref: string;
  commit: string;
  /** Base64 of `git archive --format=tar <commit> vps/aiflow-render`. No newlines. */
  archiveBase64: string;
  /**
   * True when the working tree's `vps/aiflow-render` is not the committed tree
   * at `commit`. The archive is still that commit. Uncommitted edits are not
   * what gets built.
   */
  worktreeDiffers: boolean;
};

/** Repo root that contains this file's parent `debug/` directory. */
export function aiflowRenderRepoRoot(): string {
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
export function aiflowRenderRefFromArgv(argv: readonly string[]): string {
  const i = argv.indexOf("--ref");
  if (i === -1) return DEFAULT_AIFLOW_RENDER_REF;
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

function requireOk(ran: GitRunResult, what: string): void {
  if (ran.status !== 0) {
    const detail = ran.stderr.trim() || `exit ${ran.status}`;
    throw new Error(`${what}: ${detail}`);
  }
}

function showPath(git: GitRunner, commit: string, path: string): string {
  const shown = git(["show", `${commit}:${path}`]);
  if (shown.status !== 0) {
    throw new Error(
      `ref ${commit} has no ${path}. Refusing to deploy. ${shown.stderr.trim()}`.trim()
    );
  }
  return shown.stdout.toString("utf8");
}

/**
 * Resolve `ref` in the runner's checkout and pack aiflow-render at that commit.
 * Throws when the ref is missing, the tree has no render source, or the
 * committed source does not dismiss ReferralExchange announcements. Does not fetch.
 */
export function resolveAiflowRenderSource(ref: string, git: GitRunner): AiflowRenderSource {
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

  const actions = showPath(git, commit, ACTIONS_PATH);
  if (!actions.includes(DISMISS_MARKER)) {
    throw new Error(
      `ref ${commit} ${ACTIONS_PATH} does not dismiss ReferralExchange announcements. Refusing to deploy.`
    );
  }
  const server = showPath(git, commit, SERVER_PATH);
  if (!server.includes(CAPTURE_MARKER)) {
    throw new Error(
      `ref ${commit} ${SERVER_PATH} does not dismiss announcements before the lead screenshot. Refusing to deploy.`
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
  requireOk(untracked, `could not list untracked files under ${TREE_PREFIX}`);
  const worktreeDiffers = diff.status === 1 || untracked.stdout.toString("utf8").trim().length > 0;

  return {
    ref,
    commit,
    archiveBase64: archived.stdout.toString("base64"),
    worktreeDiffers
  };
}

function assertCommitSha(commit: string): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`aiflow-render source is not a 40-character commit sha: ${JSON.stringify(commit)}`);
  }
}

function assertArchiveBase64(archiveBase64: string): void {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(archiveBase64) || archiveBase64.length % 4 !== 0) {
    throw new Error("aiflow-render archive is not valid base64");
  }
}

export type AiflowRenderRemoteExtras = {
  /** Shell inserted before the missing-.env check. Used by `--init-env`. */
  beforeEnvCheck?: string;
  /** Shell inserted after the .env exists. Used by `--seed-token`. */
  afterEnvCheck?: string;
};

/**
 * Remote bash that installs the runner's archive into `/opt/aiflow-render`
 * and rebuilds only that container. No git. Each command is its own
 * statement so `set -e` stops on the first failure (an `&&` list would not).
 */
export function buildAiflowRenderRemoteScript(
  source: { commit: string; archiveBase64: string },
  extras: AiflowRenderRemoteExtras = {}
): string {
  assertCommitSha(source.commit);
  assertArchiveBase64(source.archiveBase64);
  const commit = source.commit;
  const archiveBase64 = source.archiveBase64;
  const beforeEnvCheck = extras.beforeEnvCheck ?? "";
  const afterEnvCheck = extras.afterEnvCheck ?? "";
  return `set -euo pipefail
DEST=/opt/aiflow-render
COMMIT='${commit}'
echo "== installing aiflow-render from runner commit \${COMMIT} =="
${beforeEnvCheck}
if [ ! -f "$DEST/.env" ]; then
  echo "ERROR: $DEST/.env missing, this box never ran deploy-client.sh for render (starter tier?). Re-run with --init-env to seed it for a capability experiment, or use a render-capable tier." >&2
  exit 1
fi
${afterEnvCheck}
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
base64 -d > "$STAGE/render.tar" <<'${ARCHIVE_EOF}'
${archiveBase64}
${ARCHIVE_EOF}
tar -xf "$STAGE/render.tar" -C "$STAGE"
SRC="$STAGE/${TREE_PREFIX}"
if [ ! -f "$SRC/actions.mjs" ]; then
  echo "ERROR: archive has no ${ACTIONS_PATH}" >&2
  exit 1
fi
if [ ! -f "$SRC/server.mjs" ]; then
  echo "ERROR: archive has no ${SERVER_PATH}" >&2
  exit 1
fi
echo "== rsync aiflow-render (preserve .env + node_modules) =="
rsync -a --delete --exclude .env --exclude node_modules "$SRC/" "$DEST/"
echo "== verify render code landed =="
if ! grep -q click_text_while_present "$DEST/actions.mjs"; then
  echo "ERROR: click_text_while_present not found in synced actions.mjs" >&2
  exit 1
fi
if ! grep -q 'from "./actions.mjs"' "$DEST/server.mjs"; then
  echo "ERROR: server.mjs does not import ./actions.mjs, stale build?" >&2
  exit 1
fi
if ! grep -q checkActions "$DEST/actions.mjs"; then
  echo "ERROR: checkActions not found in synced actions.mjs (dry run would not work)" >&2
  exit 1
fi
if ! grep -q respondWithActionChecks "$DEST/server.mjs"; then
  echo "ERROR: server.mjs has no dry-run responder; a checkOnly request would PERFORM the actions" >&2
  exit 1
fi
if ! grep -q 'from "./demo.mjs"' "$DEST/server.mjs"; then
  echo "ERROR: server.mjs does not import ./demo.mjs, stale build?" >&2
  exit 1
fi
if ! grep -q '"/demo/act"' "$DEST/server.mjs"; then
  echo "ERROR: server.mjs has no /demo routes; the dashboard demo panel would get 404s forever" >&2
  exit 1
fi
if ! grep -q deriveDemoCandidates "$DEST/demo.mjs"; then
  echo "ERROR: deriveDemoCandidates not found in synced demo.mjs" >&2
  exit 1
fi
if ! grep -q 'demo\\.mjs' "$DEST/Dockerfile"; then
  echo "ERROR: Dockerfile does not COPY demo.mjs; the image would die at startup (ERR_MODULE_NOT_FOUND)" >&2
  exit 1
fi
if ! grep -q ${DISMISS_MARKER} "$DEST/actions.mjs"; then
  echo "ERROR: ${DISMISS_MARKER} not found in synced actions.mjs" >&2
  exit 1
fi
if ! grep -q ${CAPTURE_MARKER} "$DEST/server.mjs"; then
  echo "ERROR: server.mjs does not dismiss announcements before the lead screenshot" >&2
  exit 1
fi
echo "click_text_while_present present in actions.mjs, server.mjs imports it"
echo "dry-run responder present, so a checkOnly request cannot fall through to a real click"
echo "demo responder present (demo.mjs synced, routed, and copied into the image)"
echo "announcement dismisser present, so a ReferralExchange lead screenshot is not taken under the modal"
echo "== confirm render token (redacted; len=0 means the auth gate is OFF) =="
awk -F= '/^AIFLOW_RENDER_TOKEN=/{print "AIFLOW_RENDER_TOKEN len=" length($2); found=1} END{if(!found) print "WARN: AIFLOW_RENDER_TOKEN line missing in .env, auth gate OFF"}' "$DEST/.env" || true
echo "== rebuild aiflow-render container only =="
cd "$DEST"
docker compose up -d --build --force-recreate
sleep 4
echo "== render logs (tail) =="
docker logs aiflow-render --tail 25 2>&1 | tail -25
echo "== render health =="
healthy=0
for attempt in 1 2 3 4 5 6; do
  if curl -fsS -m 5 http://127.0.0.1:8080/health >/dev/null; then
    echo "health=ok (attempt $attempt)"
    healthy=1
    break
  fi
  echo "health not ready (attempt $attempt/6), retrying in 5s..."
  sleep 5
done
if [ "$healthy" -ne 1 ]; then
  echo "ERROR: aiflow-render never returned 200 on :8080/health after rebuild" >&2
  exit 1
fi
echo "== aiflow-render installed from runner commit \${COMMIT} =="
`;
}
