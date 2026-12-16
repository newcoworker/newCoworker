/**
 * Where a voice-bridge redeploy gets its source.
 *
 * The boxes carry an https GitHub remote and no credentials. Asking them to
 * `git fetch` fails with "could not read Username for 'https://github.com'".
 * The old remote script wrote that fetch as `git fetch && git reset`. Under
 * `set -e`, a failing command that is not the last command in an `&&` list
 * does not abort, so the script continued and rsynced whatever tree was
 * already on the box. A healthy rebuild of that old tree then exited 0.
 *
 * This module reads the named ref from the runner that already has the
 * private repo (a laptop checkout or a cloud agent) and packs `vps/voice-bridge`
 * at that commit. The box receives the archive over SSH stdin. It does not
 * fetch, and it does not need a GitHub login. A ref the runner does not
 * actually have is an error: we never fall back to the box's existing tree.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  GEMINI_LIVE_MODEL_DEFAULT,
  GEMINI_LIVE_MODEL_FALLBACK,
  GEMINI_LIVE_MODEL_LEGACY_PREVIEW
} from "../vps/voice-bridge/src/live-model.ts";

/** The ref the old on-box fetch requested. Still the default. */
const DEFAULT_VOICE_BRIDGE_REF = "origin/main";

const TREE_PREFIX = "vps/voice-bridge";
const INDEX_PATH = `${TREE_PREFIX}/src/index.ts`;
const CONTACTS_MARKER = 'from("contacts")';
const ARCHIVE_EOF = "VOICE_BRIDGE_ARCHIVE_EOF";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

export type VoiceBridgeSource = {
  ref: string;
  commit: string;
  /** Base64 of `git archive --format=tar <commit> vps/voice-bridge`. No newlines. */
  archiveBase64: string;
  /**
   * True when the working tree's `vps/voice-bridge` is not the committed tree
   * at `commit`. The archive is still that commit. Uncommitted edits are not
   * what gets built.
   */
  worktreeDiffers: boolean;
};

/** Repo root that contains this file's parent `debug/` directory. */
export function voiceBridgeRepoRoot(): string {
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
export function voiceBridgeRefFromArgv(argv: readonly string[]): string {
  const i = argv.indexOf("--ref");
  if (i === -1) return DEFAULT_VOICE_BRIDGE_REF;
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

/**
 * Resolve `ref` in the runner's checkout and pack voice-bridge at that commit.
 * Throws when the ref is missing, the tree has no bridge source, or the
 * committed bridge does not read `contacts`. Does not fetch.
 */
export function resolveVoiceBridgeSource(ref: string, git: GitRunner): VoiceBridgeSource {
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

  const shown = git(["show", `${commit}:${INDEX_PATH}`]);
  if (shown.status !== 0) {
    throw new Error(
      `ref ${commit} has no ${INDEX_PATH}. Refusing to deploy. ${shown.stderr.trim()}`.trim()
    );
  }
  if (!shown.stdout.toString("utf8").includes(CONTACTS_MARKER)) {
    throw new Error(
      `ref ${commit} ${INDEX_PATH} does not read the contacts table. Refusing to deploy.`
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

function assertCommitSha(commit: string): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`voice-bridge source is not a 40-character commit sha: ${JSON.stringify(commit)}`);
  }
}

function assertArchiveBase64(archiveBase64: string): void {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(archiveBase64) || archiveBase64.length % 4 !== 0) {
    throw new Error("voice-bridge archive is not valid base64");
  }
}

/**
 * Remote bash that installs the runner's archive into `/opt/voice-bridge`
 * and rebuilds only that container. No git. Each command is its own
 * statement so `set -e` stops on the first failure (an `&&` list would not).
 */
/** Model ids this script may embed into the remote bash. Empty means no pin. */
function bashLiveModelEquals(bashVar: string, modelId: string): string {
  if (!/^gemini-[a-z0-9][a-z0-9.-]*$/.test(modelId)) {
    throw new Error(`refusing to embed live model id ${JSON.stringify(modelId)}`);
  }
  return `[ ${bashVar} = "${modelId}" ]`;
}

/**
 * Bash that rewrites a preserved voice-bridge `.env`. Lockstep with
 * `planPreservedLiveModelEnv`: an enterprise pin wins, a baked
 * `gemini-3.8-live` migrates even when KEEP=1 is leftover, and a baked
 * `gemini-3.1-flash-live-preview` migrates unless KEEP=1 or that pin // pragma: allowlist secret
 * says to keep it. Reads `ENV_FILE` and `ENTERPRISE_LIVE_MODEL`.
 */
function preservedLiveModelMigrationShell(): string {
  const enterpriseRetired = [
    bashLiveModelEquals('"$ENTERPRISE_LIVE_MODEL"', GEMINI_LIVE_MODEL_FALLBACK),
    bashLiveModelEquals('"$ENTERPRISE_LIVE_MODEL"', GEMINI_LIVE_MODEL_LEGACY_PREVIEW)
  ].join(" || ");
  const currentFallback = bashLiveModelEquals('"$current_model"', GEMINI_LIVE_MODEL_FALLBACK);
  const currentPreview = bashLiveModelEquals('"$current_model"', GEMINI_LIVE_MODEL_LEGACY_PREVIEW);
  return `current_model=""
current_keep=""
if grep -qE '^GEMINI_LIVE_MODEL=' "$ENV_FILE"; then
  current_model=$(grep -E '^GEMINI_LIVE_MODEL=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\\"'")
fi
if grep -qE '^GEMINI_LIVE_KEEP_MODEL=' "$ENV_FILE"; then
  current_keep=$(grep -E '^GEMINI_LIVE_KEEP_MODEL=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\\"'")
fi
next_model="$current_model"
next_keep=""
if [ -n "$ENTERPRISE_LIVE_MODEL" ]; then
  next_model="$ENTERPRISE_LIVE_MODEL"
  if ${enterpriseRetired}; then
    next_keep=1
  fi
elif [ -z "$current_model" ]; then
  next_model="${GEMINI_LIVE_MODEL_DEFAULT}"
elif ${currentFallback}; then
  next_model="${GEMINI_LIVE_MODEL_DEFAULT}"
elif ${currentPreview}; then
  if [ "$current_keep" = "1" ]; then
    next_keep=1
  else
    next_model="${GEMINI_LIVE_MODEL_DEFAULT}"
  fi
fi
rewrite_env_key() {
  key="$1"
  value="$2"
  file="$3"
  tmp=$(mktemp)
  awk -v key="$key" -v value="$value" '
    BEGIN { found = 0 }
    index($0, key "=") == 1 {
      if (found == 0) {
        print key "=" value
        found = 1
      }
      next
    }
    { print }
    END {
      if (found == 0) print key "=" value
    }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
}
rewrite_env_key GEMINI_LIVE_MODEL "$next_model" "$ENV_FILE"
rewrite_env_key GEMINI_LIVE_KEEP_MODEL "$next_keep" "$ENV_FILE"`;
}

export function shellSingleQuoteLiveModel(value: string): string {
  if (value === "") return "''";
  if (!/^gemini-[a-z0-9][a-z0-9.-]*$/.test(value)) {
    throw new Error(`refusing to embed live model id ${JSON.stringify(value)}`);
  }
  return `'${value}'`;
}

export function buildVoiceBridgeRemoteScript(source: {
  commit: string;
  archiveBase64: string;
  /**
   * Enterprise `geminiLiveModel` for this box, or "". The remote script
   * migrates a baked `gemini-3.8-live` or `gemini-3.1-flash-live-preview` // pragma: allowlist secret
   * to `gemini-live-1`. This pin wins. `GEMINI_LIVE_KEEP_MODEL=1` keeps
   * the preview id and does not keep `gemini-3.8-live`. Lockstep with
   * `planPreservedLiveModelEnv`.
   */
  enterpriseLiveModel?: string;
}): string {
  assertCommitSha(source.commit);
  assertArchiveBase64(source.archiveBase64);
  const commit = source.commit;
  const archiveBase64 = source.archiveBase64;
  const enterpriseLiveModel = shellSingleQuoteLiveModel(source.enterpriseLiveModel ?? "");
  return `set -euo pipefail
DEST=/opt/voice-bridge
COMMIT='${commit}'
echo "== installing voice-bridge from runner commit \${COMMIT} =="
if [ ! -f "$DEST/.env" ]; then
  echo "ERROR: $DEST/.env missing, this box never provisioned the voice-bridge. Aborting so we don't deploy the bridge without its secrets." >&2
  exit 1
fi
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
base64 -d > "$STAGE/bridge.tar" <<'${ARCHIVE_EOF}'
${archiveBase64}
${ARCHIVE_EOF}
tar -xf "$STAGE/bridge.tar" -C "$STAGE"
SRC="$STAGE/${TREE_PREFIX}"
if [ ! -f "$SRC/src/index.ts" ]; then
  echo "ERROR: archive has no ${INDEX_PATH}" >&2
  exit 1
fi
if ! grep -q '${CONTACTS_MARKER}' "$SRC/src/index.ts"; then
  echo "ERROR: bridge source does not read the unified contacts table, wrong/old code synced" >&2
  exit 1
fi
echo "== rsync voice-bridge (preserve .env + node_modules + dist) =="
rsync -a --delete --exclude .env --exclude node_modules --exclude dist "$SRC/" "$DEST/"
echo "== migrate preserved GEMINI_LIVE_MODEL (planPreservedLiveModelEnv) =="
ENV_FILE="$DEST/.env"
ENTERPRISE_LIVE_MODEL=${enterpriseLiveModel}
${preservedLiveModelMigrationShell()}
echo "GEMINI_LIVE_MODEL=$next_model GEMINI_LIVE_KEEP_MODEL=\${next_keep:-<empty>}"
echo "== verify contacts-aware bridge code landed =="
if ! grep -q '${CONTACTS_MARKER}' "$DEST/src/index.ts"; then
  echo "ERROR: bridge source does not read the unified contacts table, wrong/old code synced" >&2
  exit 1
fi
echo "contacts-aware bridge code present"
echo "== confirm bridge secrets preserved (redacted) =="
grep -E '^STREAM_URL_SIGNING_SECRET=' "$DEST/.env" | sed 's/=.*/=<set>/' || echo "WARN: STREAM_URL_SIGNING_SECRET not set in $DEST/.env"
echo "== rebuild voice-bridge container only =="
cd "$DEST"
docker compose up -d --build --force-recreate
sleep 5
echo "== voice-bridge logs (tail) =="
docker compose logs --no-color --tail 25 voice-bridge 2>&1 | tail -25
echo "== voice-bridge health =="
# Fail the redeploy (exit 1) if the bridge never serves 200. Retry across the
# container start_period so a slow warmup is not a false negative.
healthy=0
for attempt in 1 2 3 4 5 6; do
  if curl -fsS -m 5 http://127.0.0.1:8090/ >/dev/null; then
    echo "health=ok (attempt $attempt)"
    healthy=1
    break
  fi
  echo "health not ready (attempt $attempt/6), retrying in 5s..."
  sleep 5
done
if [ "$healthy" -ne 1 ]; then
  echo "ERROR: voice-bridge never returned 200 on :8090 after rebuild" >&2
  exit 1
fi
echo "== voice-bridge installed from runner commit \${COMMIT} =="
`;
}
