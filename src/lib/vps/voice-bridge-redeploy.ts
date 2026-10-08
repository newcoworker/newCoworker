/**
 * Server-side voice-bridge redeploy for the admin panel.
 *
 * Mirrors `debug/redeploy-voice-bridge.ts` but runs inside the Vercel app
 * instead of from a laptop checkout:
 *   - packs `vps/voice-bridge` from THIS deployment's filesystem (bundled via
 *     `vercel.json` outputFileTracingIncludes), not from git — serverless
 *     functions have no git checkout.
 *   - streams the archive to the tenant's VPS over SSH (key from the DB,
 *     IP via the Hostinger API) and rebuilds ONLY the voice-bridge container.
 *   - preserves the box's `.env` (secrets never leave the box).
 *
 * The deployment this code runs on IS the source of truth: Vercel deploys on
 * every merge to main, so the bundled `vps/voice-bridge` is the latest merged
 * code. Triggering a redeploy before Vercel finishes deploying a merge would
 * push the previous code; the API route surfaces the deployment commit SHA
 * so the UI can warn when it looks stale.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as tar from "tar";
import { sshExec } from "@/lib/hostinger/ssh";

const TREE_DIR = "vps/voice-bridge";
const INDEX_PATH = "src/index.ts";
/** Marker proving the bundled source is the contacts-aware bridge. */
const CONTACTS_MARKER = 'from("contacts")';
const ARCHIVE_EOF = "VOICE_BRIDGE_ARCHIVE_EOF";
const HEALTH_PORT = 8090;

/** Files never shipped to the box (same exclusions as the debug script). */
const EXCLUDE = [".env", "node_modules", "dist", ".git"];

export type VoiceBridgeRedeployResult = {
  ok: boolean;
  /** Commit SHA this deployment was built from (Vercel env). */
  commit: string;
  /** SHA-256 of the shipped archive, for the audit log. */
  archiveSha256: string;
  /** Tail of the remote output on failure. */
  outputTail?: string;
};

function assertSafeBase64(value: string, what: string): void {
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length === 0) {
    throw new Error(`unsafe ${what}: not base64`);
  }
}

/**
 * Pack `vps/voice-bridge` from the deployed filesystem into a base64 tar.
 * Throws if the directory or the contacts marker is missing (wrong bundle).
 */
export async function packVoiceBridgeSource(): Promise<{
  archiveBase64: string;
  archiveSha256: string;
}> {
  const dir = path.join(process.cwd(), TREE_DIR);
  const indexFile = path.join(dir, INDEX_PATH);
  let indexContent: string;
  try {
    indexContent = await fs.readFile(indexFile, "utf8");
  } catch {
    throw new Error(
      `${TREE_DIR}/${INDEX_PATH} not found in this deployment bundle. ` +
        `Check vercel.json outputFileTracingIncludes.`
    );
  }
  if (!indexContent.includes(CONTACTS_MARKER)) {
    throw new Error(
      `bundled bridge source is missing the contacts marker (${CONTACTS_MARKER}); refusing to ship stale code`
    );
  }

  const { PassThrough } = await import("node:stream");
  const out = new PassThrough();
  const bufs: Buffer[] = [];
  out.on("data", (c: Buffer) => bufs.push(c));
  const done = new Promise<void>((resolve, reject) => {
    out.on("end", () => resolve());
    out.on("error", reject);
  });
  tar
    .c(
      {
        gzip: false,
        cwd: process.cwd(),
        filter: (p) => {
          const rel = path.relative(TREE_DIR, p);
          return !EXCLUDE.some((e) => rel === e || rel.startsWith(`${e}/`));
        }
      },
      [TREE_DIR]
    )
    .pipe(out);
  await done;

  const archive = Buffer.concat(bufs);
  if (archive.length === 0) throw new Error("packed voice-bridge archive is empty");
  return {
    archiveBase64: archive.toString("base64"),
    archiveSha256: createHash("sha256").update(archive).digest("hex")
  };
}

/**
 * Remote install script. Same shape as the debug script's
 * `buildVoiceBridgeRemoteScript`: verifies the box was provisioned, stages
 * the archive, rsyncs (preserving `.env`), rebuilds only the voice-bridge
 * container, and health-checks `:8090`.
 */
export function buildVoiceBridgeRemoteScript(source: {
  commit: string;
  archiveBase64: string;
}): string {
  if (!/^[0-9a-f]{7,40}$/i.test(source.commit)) {
    throw new Error(`unsafe commit ${JSON.stringify(source.commit)}`);
  }
  assertSafeBase64(source.archiveBase64, "archive");
  const commit = source.commit;
  const archiveBase64 = source.archiveBase64;
  return `set -euo pipefail
DEST=/opt/voice-bridge
COMMIT='${commit}'
echo "== installing voice-bridge from admin commit \\${COMMIT} =="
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
SRC="$STAGE/${TREE_DIR}"
if [ ! -f "$SRC/${INDEX_PATH}" ]; then
  echo "ERROR: archive has no ${TREE_DIR}/${INDEX_PATH}" >&2
  exit 1
fi
if ! grep -q '${CONTACTS_MARKER}' "$SRC/${INDEX_PATH}"; then
  echo "ERROR: bridge source does not read the unified contacts table, wrong/old code synced" >&2
  exit 1
fi
echo "== rsync voice-bridge (preserve .env + node_modules + dist) =="
rsync -a --delete --exclude .env --exclude node_modules --exclude dist "$SRC/" "$DEST/"
echo "== verify contacts-aware bridge code landed =="
if ! grep -q '${CONTACTS_MARKER}' "$DEST/${INDEX_PATH}"; then
  echo "ERROR: bridge source does not read the unified contacts table, wrong/old code synced" >&2
  exit 1
fi
echo "contacts-aware bridge code present"
echo "== confirm bridge secrets preserved (redacted) =="
grep -E '^(STREAM_URL_SIGNING_SECRET|SUPABASE_URL|GOOGLE_API_KEY)=' "$DEST/.env" | sed -E 's/=(.*)/=<redacted>/'
echo "== rebuild voice-bridge container only =="
cd "$DEST"
docker compose up -d --build --force-recreate
sleep 5
echo "== voice-bridge logs (tail) =="
docker compose logs --no-color --tail 25 voice-bridge 2>&1 | tail -25
echo "== voice-bridge health =="
healthy=0
for attempt in 1 2 3 4 5 6; do
  if curl -fsS -m 5 http://127.0.0.1:${HEALTH_PORT}/ >/dev/null; then
    echo "health=ok (attempt $attempt)"
    healthy=1
    break
  fi
  echo "health not ready (attempt $attempt/6), retrying in 5s..."
  sleep 5
done
if [ "$healthy" -ne 1 ]; then
  echo "ERROR: voice-bridge never returned 200 on :${HEALTH_PORT} after rebuild" >&2
  exit 1
fi
echo "== voice-bridge installed from admin commit \\${COMMIT} =="
`;
}

/** Deployment commit SHA, for staleness warnings. */
export function deploymentCommitSha(): string {
  return (
    process.env.VERCEL_GIT_COMMIT_SHA ??
    process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ??
    "unknown"
  );
}

export type VoiceBridgeSshTarget = {
  host: string;
  username: string;
  privateKeyPem: string;
};

/**
 * Run the full redeploy against one box. Streams remote output to `onLog`.
 * Does NOT check for live calls; the API route does that first.
 */
export async function redeployVoiceBridgeToBox(opts: {
  target: VoiceBridgeSshTarget;
  onLog?: (chunk: string) => void;
  timeoutMs?: number;
}): Promise<VoiceBridgeRedeployResult> {
  const commit = deploymentCommitSha();
  const { archiveBase64, archiveSha256 } = await packVoiceBridgeSource();
  const remoteScript = buildVoiceBridgeRemoteScript({ commit, archiveBase64 });

  let output = "";
  const onChunk = (c: string) => {
    output += c;
    opts.onLog?.(c);
  };

  const res = await sshExec({
    host: opts.target.host,
    username: opts.target.username,
    privateKeyPem: opts.target.privateKeyPem,
    command: "bash -s",
    stdin: remoteScript,
    timeoutMs: opts.timeoutMs ?? 8 * 60 * 1000,
    onStdout: onChunk,
    onStderr: onChunk
  });

  const tail = output.slice(-4000);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      commit,
      archiveSha256,
      outputTail: tail || `exitCode=${res.exitCode}`
    };
  }
  return { ok: true, commit, archiveSha256 };
}
