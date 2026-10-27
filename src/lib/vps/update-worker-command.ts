/**
 * Chat-worker files and the shell that runs after they land on a box.
 *
 * debug/update-all-vps.ts, debug/deploy-worker.ts, and the admin
 * "Update chat worker" job all install through `redeployVpsService`.
 * The CLI packs `vps/chat-worker` plus `vps/scripts/heartbeat.sh` with
 * `git archive` of a ref the runner already has. The admin path packs
 * the same paths from the deployed bundle with ustar. The box receives
 * that archive on `bash -s` stdin. It does not fetch, and it has no
 * GitHub credentials. Full client deploys delete `.git` on the box, so
 * a fetch there fails with exit 128.
 *
 * The rsync, heartbeat install, capture-env reconcile, and compose
 * rebuild below are the steps the old on-box script ran after its
 * fetch. They run only after the archive's code marker is on disk.
 *
 * Why the env reconcile: rsync excludes `.env`, so a code-only roll
 * never refreshes the worker's environment. When capture moved to a
 * direct Google call, existing boxes' `/opt/chat-worker/.env` still
 * lacked GOOGLE_API_KEY and still carried a dead
 * MEMORY_CAPTURE_ROUTER_URL, so capture silently no-op'd until each
 * box was hand-patched. This block re-derives the managed capture vars
 * from `/opt/rowboat/.env` (where deploy-client.sh writes
 * GOOGLE_API_KEY and OLLAMA_MODEL), with the same keyless fallback
 * deploy-client.sh uses. It only touches the managed keys
 * (GOOGLE_API_KEY, MEMORY_CAPTURE_*, OLLAMA_BASE_URL) and removes the
 * dead router var. Every other line in `.env` stays.
 *
 * Heartbeat install used to live only in deploy-client.sh, so a
 * heartbeat or posture change needed a full per-box redeploy. The
 * README points at `update-all-vps` for `vps/` changes, so this roll
 * has to install the one `vps/` file that is not the container.
 *
 * `postInstall` and `afterRebuild` run inside the remote script's
 * `set -euo pipefail`, where `$DEST` and `$STAGE` are already set.
 * Each command is its own statement. An `&&` list would let `set -e`
 * ignore a failure that is not the last command, which is how the old
 * fetch kept going and rebuilt the tree already on the box.
 */

/** Repo-relative tree `git archive` and the ustar packer both ship. */
export const CHAT_WORKER_TREE = "vps/chat-worker";

/** File the code-marker check reads. Relative to `CHAT_WORKER_TREE`. */
export const CHAT_WORKER_MARKER_FILE = "worker.mjs";

/** String that must appear in `CHAT_WORKER_MARKER_FILE`. */
export const CHAT_WORKER_CODE_MARKER = "MEMORY_CAPTURE";

/** Repo-relative heartbeat script packed beside the worker tree. */
export const CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH = "vps/scripts/heartbeat.sh";

/** Where cron already runs the heartbeat. Same path deploy-client.sh installs. */
export const CHAT_WORKER_HEARTBEAT_INSTALL_PATH = "/opt/newcoworker/scripts/heartbeat.sh"; // pragma: allowlist secret

/**
 * Shell after the worker tree is rsynced into `$DEST` and before compose.
 * `$STAGE` is the temp dir the archive was extracted into.
 */
export const CHAT_WORKER_POST_INSTALL = `echo "== docker-compose extra_hosts check =="
grep -n "host.docker.internal" "$DEST/docker-compose.yml" || echo "NO extra_hosts!"

echo "== install heartbeat.sh =="
mkdir -p /opt/newcoworker/scripts # // pragma: allowlist secret
HB="$STAGE/${CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH}"
if [ ! -f "$HB" ]; then
  echo "ERROR: archive has no ${CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH}" >&2
  exit 1
fi
install -m 0755 "$HB" "${CHAT_WORKER_HEARTBEAT_INSTALL_PATH}" # // pragma: allowlist secret
echo "heartbeat.sh installed/updated"

echo "== reconcile capture env =="
RB_ENV=/opt/rowboat/.env # // pragma: allowlist secret
CW_ENV="$DEST/.env"
if [ ! -f "$CW_ENV" ]; then
  echo "WARN: $CW_ENV missing, skipping env reconcile (deploy-client.sh has not run on this box)"
else
  # Authoritative per-tenant secrets/config live in /opt/rowboat/.env. # // pragma: allowlist secret
  GK=$(grep -m1 '^GOOGLE_API_KEY=' "$RB_ENV" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  OLM=$(grep -m1 '^OLLAMA_MODEL=' "$RB_ENV" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  OLM=\${OLM:-qwen3:4b-instruct}
  # upsert KEY VALUE, replace any existing line(s), then append exactly one.
  upsert() { local k="$1"; shift; sed -i "/^\${k}=/d" "$CW_ENV"; printf '%s=%s\\n' "$k" "$*" >> "$CW_ENV"; }
  # Dead since the worker calls Google directly (POST to the co-located router
  # black-holes on the cross-network worker container).
  sed -i '/^MEMORY_CAPTURE_ROUTER_URL=/d' "$CW_ENV"
  # Resolve the capture model with the SAME keyless fallback deploy-client.sh
  # uses: a gemini-* tag needs a key, so degrade to the local Ollama tag when
  # the box has none (matches the worker's /^gemini[-_.]/i detection).
  MCM=$(grep -m1 '^MEMORY_CAPTURE_MODEL=' "$CW_ENV" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
  MCM=\${MCM:-gemini-2.5-flash-lite}
  MCM_LC=$(printf '%s' "$MCM" | tr '[:upper:]' '[:lower:]')
  case "$MCM_LC" in
    gemini-*|gemini_*|gemini.*)
      if [ -z "$GK" ]; then
        echo "WARNING: capture model $MCM needs GOOGLE_API_KEY but none in $RB_ENV; falling back to local $OLM"
        MCM="$OLM"
      fi
      ;;
  esac
  upsert MEMORY_CAPTURE_MODEL "$MCM"
  if [ -n "$GK" ]; then upsert GOOGLE_API_KEY "$GK"; else echo "NOTE: no GOOGLE_API_KEY in $RB_ENV (keyless host)"; fi
  # Ensure the remaining managed vars exist; preserve any explicit overrides.
  grep -q '^MEMORY_CAPTURE_ENABLED=' "$CW_ENV" || echo 'MEMORY_CAPTURE_ENABLED=true' >> "$CW_ENV"
  grep -q '^MEMORY_CAPTURE_GEMINI_BASE_URL=' "$CW_ENV" || echo 'MEMORY_CAPTURE_GEMINI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai' >> "$CW_ENV"
  grep -q '^MEMORY_CAPTURE_TIMEOUT_MS=' "$CW_ENV" || echo 'MEMORY_CAPTURE_TIMEOUT_MS=30000' >> "$CW_ENV"
  grep -q '^OLLAMA_BASE_URL=' "$CW_ENV" || echo 'OLLAMA_BASE_URL=http://host.docker.internal:11434' >> "$CW_ENV"
  chmod 600 "$CW_ENV"
fi
`;

/** Shell after compose recreates the container, before the running check. */
export const CHAT_WORKER_AFTER_REBUILD = `echo "== worker env (capture vars; key redacted) =="
grep -E "MEMORY_CAPTURE|OLLAMA_BASE_URL|WORKER_VERCEL_BASE_URL|GOOGLE_API_KEY" "$DEST/.env" | sed 's/^GOOGLE_API_KEY=.*/GOOGLE_API_KEY=<set>/' || echo "(none, relying on code defaults)"
echo "== worker logs (tail) =="
docker logs chat-worker --tail 20 2>&1 | tail -20
`;
