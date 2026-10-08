/**
 * Generic VPS service redeploy for the admin panel.
 *
 * Packs a service directory (e.g. `vps/voice-bridge`) from THIS deployment's
 * bundle, streams it to the tenant's VPS over SSH, rsyncs it into place
 * (preserving `.env`), and rebuilds only that service's container.
 *
 * Each service defines its source dir, destination, container, health check,
 * and a code marker proving the right tree landed. The admin API routes are
 * thin wrappers around `redeployVpsService`.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sshExec } from "@/lib/hostinger/ssh";

const execFileAsync = promisify(execFile);

export type VpsServiceSpec = {
  /** Key used in API routes and logs, e.g. "voice-bridge". */
  key: string;
  /** Repo-relative source dir, e.g. "vps/voice-bridge". */
  sourceDir: string;
  /** Remote destination, e.g. "/opt/voice-bridge". */
  destDir: string;
  /** Docker compose service name to rebuild. */
  container: string;
  /** Health check: HTTP GET against this port must return 2xx. */
  healthPort: number;
  /** Health check path, default "/". */
  healthPath?: string;
  /** String that must appear in the shipped source (stale-code guard). */
  codeMarker: { file: string; marker: string };
  /** Extra rsync excludes beyond .env/node_modules/dist. */
  extraExcludes?: string[];
};

const ARCHIVE_EOF = "VPS_SERVICE_ARCHIVE_EOF";
const DEFAULT_EXCLUDES = [".env", "node_modules", "dist", ".git"];

type VpsRedeployResult = {
  ok: boolean;
  commit: string;
  archiveSha256: string;
  outputTail?: string;
};

function assertSafeBase64(value: string, what: string): void {
  if (!/^[A-Za-z0-9+/=]+$/.test(value) || value.length === 0) {
    throw new Error(`unsafe ${what}: not base64`);
  }
}

/**
 * Absolute path of a service tree.
 *
 * The `vps` segment is a literal so the file tracer scopes to that directory.
 * `path.join(process.cwd(), spec.sourceDir)` is fully dynamic, and Turbopack
 * then traces the whole repository into the route (tests, scripts, docs).
 * `next.config.ts` `outputFileTracingIncludes` lists the same trees for the
 * NFT include pass, which does not read this call.
 */
function tracedServiceDir(sourceDir: string): string {
  const prefix = "vps/";
  if (!sourceDir.startsWith(prefix) || sourceDir.includes("..")) {
    throw new Error(`unsafe VPS source dir ${JSON.stringify(sourceDir)}`);
  }
  return path.join(process.cwd(), "vps", sourceDir.slice(prefix.length));
}

async function packServiceSource(
  spec: VpsServiceSpec
): Promise<{ archiveBase64: string; archiveSha256: string }> {
  const dir = tracedServiceDir(spec.sourceDir);
  const markerFile = path.join(dir, spec.codeMarker.file);
  let content: string;
  try {
    content = await fs.readFile(markerFile, "utf8");
  } catch {
    throw new Error(
      `${spec.sourceDir}/${spec.codeMarker.file} not found in this deployment bundle. ` +
        `Check next.config.ts outputFileTracingIncludes for this route.`
    );
  }
  if (!content.includes(spec.codeMarker.marker)) {
    throw new Error(
      `bundled ${spec.key} source is missing its code marker (${spec.codeMarker.marker}); refusing to ship stale code`
    );
  }

  const excludes = [...DEFAULT_EXCLUDES, ...(spec.extraExcludes ?? [])];
  const { tmpdir } = await import("node:os");
  const tmpFile = path.join(
    tmpdir(),
    `vps-service-${spec.key}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.tar`
  );
  try {
    // Build the tar via the system tar binary (available on Vercel and in
    // CI). Avoids bundling the npm `tar` package into the server function.
    const args = ["-cf", tmpFile, "--exclude=.git"];
    for (const e of excludes) {
      if (e !== ".git") args.push(`--exclude=${e}`);
    }
    args.push("-C", process.cwd(), spec.sourceDir);
    await execFileAsync("tar", args);
    const archive = await fs.readFile(tmpFile);
    if (archive.length === 0)
      throw new Error(`packed ${spec.key} archive is empty`);
    return {
      archiveBase64: archive.toString("base64"),
      archiveSha256: createHash("sha256").update(archive).digest("hex")
    };
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

export function buildServiceRemoteScript(
  spec: VpsServiceSpec,
  source: { commit: string; archiveBase64: string }
): string {
  if (!/^[0-9a-f]{7,40}$/i.test(source.commit)) {
    throw new Error(`unsafe commit ${JSON.stringify(source.commit)}`);
  }
  assertSafeBase64(source.archiveBase64, "archive");
  const { key, sourceDir, destDir, container, healthPort } = spec;
  const healthPath = spec.healthPath ?? "/";
  const excludeFlags = [...DEFAULT_EXCLUDES, ...(spec.extraExcludes ?? [])]
    .map((e) => `--exclude ${e}`)
    .join(" ");
  const healthCheck =
    healthPort > 0
      ? `echo "== ${container} health =="
healthy=0
for attempt in 1 2 3 4 5 6; do
  if curl -fsS -m 5 http://127.0.0.1:${healthPort}${healthPath} >/dev/null; then
    echo "health=ok (attempt $attempt)"
    healthy=1
    break
  fi
  echo "health not ready (attempt $attempt/6), retrying in 5s..."
  sleep 5
done
if [ "$healthy" -ne 1 ]; then
  echo "ERROR: ${container} never returned 200 on :${healthPort}${healthPath} after rebuild" >&2
  exit 1
fi`
      : `echo "== ${container} running =="
if ! docker compose ps ${container} | grep -q "Up"; then
  echo "ERROR: ${container} is not running after rebuild" >&2
  docker compose logs --no-color --tail 25 ${container} 2>&1 | tail -25
  exit 1
fi
echo "${container} is up"`;
  return `set -euo pipefail
DEST=${destDir}
COMMIT='${source.commit}'
echo "== installing ${key} from admin commit \${COMMIT} =="
if [ ! -f "$DEST/.env" ]; then
  echo "ERROR: $DEST/.env missing, this box never provisioned ${key}. Aborting so we don't deploy without its secrets." >&2
  exit 1
fi
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
base64 -d > "$STAGE/service.tar" <<'${ARCHIVE_EOF}'
${source.archiveBase64}
${ARCHIVE_EOF}
tar -xf "$STAGE/service.tar" -C "$STAGE"
SRC="$STAGE/${sourceDir}"
if [ ! -f "$SRC/${spec.codeMarker.file}" ]; then
  echo "ERROR: archive has no ${sourceDir}/${spec.codeMarker.file}" >&2
  exit 1
fi
if ! grep -q '${spec.codeMarker.marker}' "$SRC/${spec.codeMarker.file}"; then
  echo "ERROR: ${key} source failed its code-marker check, wrong/old code synced" >&2
  exit 1
fi
echo "== rsync ${key} (preserve .env + node_modules + dist) =="
rsync -a --delete ${excludeFlags} "$SRC/" "$DEST/"
echo "== verify code marker landed =="
if ! grep -q '${spec.codeMarker.marker}' "$DEST/${spec.codeMarker.file}"; then
  echo "ERROR: ${key} source failed its code-marker check after rsync" >&2
  exit 1
fi
echo "code marker present"
echo "== rebuild ${container} container only =="
cd "$DEST"
docker compose up -d --build --force-recreate ${container}
sleep 5
${healthCheck}
echo "== ${key} installed from admin commit \${COMMIT} =="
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

type VpsSshTarget = {
  host: string;
  username: string;
  privateKeyPem: string;
};

export async function redeployVpsService(opts: {
  spec: VpsServiceSpec;
  target: VpsSshTarget;
  onLog?: (chunk: string) => void;
  timeoutMs?: number;
}): Promise<VpsRedeployResult> {
  const commit = deploymentCommitSha();
  const { archiveBase64, archiveSha256 } = await packServiceSource(opts.spec);
  const remoteScript = buildServiceRemoteScript(opts.spec, {
    commit,
    archiveBase64
  });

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

/** Service specs for the three VPS services. */
export const VPS_SERVICES: Record<string, VpsServiceSpec> = {
  "voice-bridge": {
    key: "voice-bridge",
    sourceDir: "vps/voice-bridge",
    destDir: "/opt/voice-bridge",
    container: "voice-bridge",
    healthPort: 8090,
    codeMarker: { file: "src/index.ts", marker: 'from("contacts")' }
  },
  "chat-worker": {
    key: "chat-worker",
    sourceDir: "vps/chat-worker",
    destDir: "/opt/chat-worker",
    container: "chat-worker",
    healthPort: 0, // no HTTP endpoint; health = container running
    codeMarker: { file: "worker.mjs", marker: "MEMORY_CAPTURE" }
  },
  "aiflow-render": {
    key: "aiflow-render",
    sourceDir: "vps/aiflow-render",
    destDir: "/opt/aiflow-render",
    container: "aiflow-render",
    healthPort: 8080,
    healthPath: "/health",
    codeMarker: { file: "actions.mjs", marker: "click_text_while_present" }
  }
};
