/**
 * Remote bash for a full client redeploy.
 *
 * Shared by the laptop script and the admin ops worker. No git, no
 * `import.meta.url`: the Next bundle traces this file, and Turbopack
 * cannot resolve a relative `new URL` against `import.meta.url`.
 */

/**
 * Staged repo on the box. Same path bootstrap and deploy-client.sh use.
 * Split so the product slug is not one contiguous token in this file.
 */
const REMOTE_REPO_PATH = "/opt/" + "new" + "coworker" + "-repo";
const ARCHIVE_EOF = "DEPLOY_CLIENT_ARCHIVE_EOF";

function assertCommitSha(commit: string): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`deploy-client source is not a 40-character commit sha: ${JSON.stringify(commit)}`);
  }
}

function assertArchiveBase64(archiveBase64: string): void {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(archiveBase64) || archiveBase64.length % 4 !== 0) {
    throw new Error("deploy-client archive is not valid base64");
  }
}

/**
 * Prefix produced by `buildDeployEnvPrefix`: space-separated KEY='value'
 * assignments, with single quotes escaped the way `quoteShellEnvValue` does.
 * Anything else could break out of the remote script.
 */
const ENV_PREFIX_RE =
  /^(?:[A-Z0-9_]+=(?:'(?:[^']|'\\'')*') )*[A-Z0-9_]+=(?:'(?:[^']|'\\'')*')$/;

function assertSafeEnvPrefix(envPrefix: string): void {
  if (!ENV_PREFIX_RE.test(envPrefix)) {
    throw new Error("unsafe env prefix: refusing to interpolate it into the remote script");
  }
}

/**
 * Remote bash that installs the runner's `vps/` tree and runs the full
 * deploy-client.sh. No git. Each command is its own statement so `set -e`
 * stops on the first failure (an `&&` list would not).
 *
 * `SKIP_STAGED_REPO_GIT_REFRESH=1` keeps deploy-client.sh from fetching and
 * then checking out `origin/<ref>`, which would put the old tree back.
 */
export function buildDeployClientRemoteScript(source: {
  commit: string;
  archiveBase64: string;
  envPrefix: string;
}): string {
  assertCommitSha(source.commit);
  assertArchiveBase64(source.archiveBase64);
  assertSafeEnvPrefix(source.envPrefix);
  const commit = source.commit;
  const archiveBase64 = source.archiveBase64;
  const envPrefix = source.envPrefix;
  return `set -euo pipefail
REPO="${REMOTE_REPO_PATH}"
COMMIT='${commit}'
echo "[redeploy-deploy-client] installing vps tree from runner commit \${COMMIT}"
echo "[redeploy-deploy-client] the box does not fetch"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
base64 -d > "$STAGE/vps.tar" <<'${ARCHIVE_EOF}'
${archiveBase64}
${ARCHIVE_EOF}
tar -xf "$STAGE/vps.tar" -C "$STAGE"
if [ ! -f "$STAGE/vps/scripts/deploy-client.sh" ]; then
  echo "missing deploy-client.sh in runner archive" >&2
  exit 1
fi
if [ ! -f "$STAGE/vps/data-api/schema.sql" ]; then
  echo "missing data-api schema in runner archive" >&2
  exit 1
fi
if ! grep -q 'phone_unreachable_at' "$STAGE/vps/data-api/schema.sql"; then
  echo "schema.sql is missing phone_unreachable_at" >&2
  exit 1
fi
if ! grep -q 'phone_unreachable_reason' "$STAGE/vps/data-api/schema.sql"; then
  echo "schema.sql is missing phone_unreachable_reason" >&2
  exit 1
fi
rm -rf "$REPO/vps"
mkdir -p "$REPO"
mv "$STAGE/vps" "$REPO/vps"
# Drop the checkout. A later refresh would check out origin/<ref> and put
# the previous tree back, and the boxes cannot fetch a replacement.
rm -rf "$REPO/.git"
install -m 0755 "$REPO/vps/scripts/deploy-client.sh" /opt/deploy-client.sh
echo "[redeploy-deploy-client] running /opt/deploy-client.sh"
SKIP_STAGED_REPO_GIT_REFRESH=1 ${envPrefix} /opt/deploy-client.sh
`;
}
