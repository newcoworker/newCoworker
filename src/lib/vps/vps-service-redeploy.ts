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
import { sshExec } from "@/lib/hostinger/ssh";
import {
  CHAT_WORKER_AFTER_REBUILD,
  CHAT_WORKER_CODE_MARKER,
  CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH,
  CHAT_WORKER_MARKER_FILE,
  CHAT_WORKER_POST_INSTALL,
  CHAT_WORKER_TREE
} from "@/lib/vps/update-worker-command";
import { packUstar, type UstarEntry } from "@/lib/vps/ustar";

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
  /**
   * Repo-relative files packed beside `sourceDir`. Chat-worker ships
   * `vps/scripts/heartbeat.sh` this way. Each path must stay under `vps/`
   * and must not sit inside `sourceDir`.
   */
  extraFiles?: readonly string[];
  /**
   * Shell inserted after the code marker is on disk and before compose.
   * The remote script has already set `$DEST` and `$STAGE`. Static text
   * only: this string is not a place for user input.
   */
  postInstall?: string;
  /** Shell inserted after compose and the short sleep, before the health check. */
  afterRebuild?: string;
  /**
   * `abort` (default) stops before extract when `$DEST/.env` is missing.
   * `warn` continues so the post-install step can skip an env rewrite
   * and still rebuild. Chat-worker uses `warn`, which is what the fleet
   * update has always done on a box deploy-client.sh has not finished.
   */
  missingDestEnv?: "abort" | "warn";
};

const ARCHIVE_EOF = "VPS_SERVICE_ARCHIVE_EOF";
const DEFAULT_EXCLUDES = [".env", "node_modules", "dist", ".git"];

/**
 * Packing the service tree failed. The admin route returns this message
 * instead of the generic "An unexpected error occurred" from handleRouteError.
 */
export class ServiceSourcePackError extends Error {
  constructor(key: string, detail: string) {
    super(`failed to pack ${key} source: ${detail}`);
    this.name = "ServiceSourcePackError";
  }
}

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

/**
 * Exclude list for the archive. `.git` is always dropped, including when a
 * caller edits DEFAULT_EXCLUDES. A pattern with no slash matches a single
 * path segment (tar's `--exclude=node_modules`). A pattern with a slash
 * matches that path or any suffix of it (tar's `--exclude=src/secret.txt`).
 */
function archiveExcludes(spec: VpsServiceSpec): string[] {
  return [".git", ...DEFAULT_EXCLUDES, ...(spec.extraExcludes ?? [])];
}

function matchesSlashPattern(archivePath: string, pattern: string): boolean {
  let rest = archivePath;
  for (;;) {
    if (rest === pattern || rest.startsWith(`${pattern}/`)) return true;
    const slash = rest.indexOf("/");
    if (slash === -1) return false;
    rest = rest.slice(slash + 1);
  }
}

function isExcluded(archivePath: string, excludes: readonly string[]): boolean {
  const base = archivePath.slice(archivePath.lastIndexOf("/") + 1);
  for (const pattern of excludes) {
    if (pattern.includes("/")) {
      if (matchesSlashPattern(archivePath, pattern)) return true;
    } else if (base === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Walk the traced service directory. Archive paths stay prefixed by
 * `sourceDir`, the same names `tar -C <cwd> <sourceDir>` wrote.
 */
async function collectServiceEntries(
  absDir: string,
  archivePrefix: string,
  excludes: readonly string[]
): Promise<UstarEntry[]> {
  const entries: UstarEntry[] = [];

  async function walk(abs: string, archivePath: string): Promise<void> {
    if (isExcluded(archivePath, excludes)) return;
    const lst = await fs.lstat(abs);
    const mtime = Math.floor(lst.mtimeMs / 1000);
    if (lst.isDirectory()) {
      entries.push({ path: archivePath, mode: lst.mode & 0o7777, mtime });
      const names = await fs.readdir(abs);
      for (const name of names) {
        await walk(path.join(abs, name), `${archivePath}/${name}`);
      }
      return;
    }
    if (!lst.isFile()) {
      throw new Error(`refusing to pack non-regular file ${archivePath}`);
    }
    entries.push({
      path: archivePath,
      mode: lst.mode & 0o7777,
      mtime,
      data: await fs.readFile(abs)
    });
  }

  await walk(absDir, archivePrefix);
  return entries;
}

function assertExtraFilePath(repoPath: string): void {
  if (!/^vps\/[A-Za-z0-9._/-]+$/.test(repoPath) || repoPath.includes("..") || repoPath.endsWith("/")) {
    throw new Error(`unsafe VPS extra file ${JSON.stringify(repoPath)}`);
  }
}

/**
 * Absolute path of one extra file. The `vps` segment is a literal so the
 * file tracer can see the directory, same as `tracedServiceDir`.
 */
function tracedExtraFile(repoPath: string): string {
  assertExtraFilePath(repoPath);
  return path.join(process.cwd(), "vps", repoPath.slice("vps/".length));
}

async function packExtraFile(spec: VpsServiceSpec, repoPath: string): Promise<UstarEntry> {
  const abs = tracedExtraFile(repoPath);
  if (repoPath === spec.sourceDir || repoPath.startsWith(`${spec.sourceDir}/`)) {
    throw new Error(`${repoPath} is inside ${spec.sourceDir}. Refusing to pack it twice.`);
  }
  let lst;
  try {
    lst = await fs.lstat(abs);
  } catch {
    throw new Error(
      `${repoPath} not found in this deployment bundle. ` +
        `Check next.config.ts outputFileTracingIncludes for this route.`
    );
  }
  if (!lst.isFile()) {
    throw new Error(`refusing to pack non-regular file ${repoPath}`);
  }
  const data = await fs.readFile(abs);
  if (data.length === 0) {
    throw new Error(`${repoPath} is empty. Refusing to deploy.`);
  }
  return {
    path: repoPath,
    mode: lst.mode & 0o7777,
    mtime: Math.floor(lst.mtimeMs / 1000),
    data
  };
}

export async function packVpsServiceSource(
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

  const entries = await collectServiceEntries(dir, spec.sourceDir, archiveExcludes(spec));
  for (const extra of spec.extraFiles ?? []) {
    entries.push(await packExtraFile(spec, extra));
  }
  if (!entries.some((entry) => entry.data !== undefined)) {
    throw new Error(`packed ${spec.key} archive is empty`);
  }
  // In-process ustar. Vercel's nodejs24.x runtime has no tar binary.
  const archive = packUstar(entries);
  return {
    archiveBase64: archive.toString("base64"),
    archiveSha256: createHash("sha256").update(archive).digest("hex")
  };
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
  const envGuard =
    spec.missingDestEnv === "warn"
      ? ""
      : `if [ ! -f "$DEST/.env" ]; then
  echo "ERROR: $DEST/.env missing, this box never provisioned ${key}. Aborting so we don't deploy without its secrets." >&2
  exit 1
fi`;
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
echo "== installing ${key} from commit \${COMMIT} =="
${envGuard}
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
${spec.postInstall ?? ""}echo "== rebuild ${container} container only =="
cd "$DEST"
docker compose up -d --build --force-recreate ${container}
sleep 5
${spec.afterRebuild ?? ""}${healthCheck}
echo "== ${key} installed from commit \${COMMIT} =="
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
  /**
   * Prebuilt archive. The CLI passes `git archive` of a ref this checkout
   * already has. Omit it and the deployed bundle is packed in process.
   */
  source?: { commit: string; archiveBase64: string };
  onLog?: (chunk: string) => void;
  timeoutMs?: number;
}): Promise<VpsRedeployResult> {
  let commit: string;
  let archiveBase64: string;
  let archiveSha256: string | null = null;
  if (opts.source) {
    commit = opts.source.commit;
    archiveBase64 = opts.source.archiveBase64;
  } else {
    commit = deploymentCommitSha();
    try {
      const packed = await packVpsServiceSource(opts.spec);
      archiveBase64 = packed.archiveBase64;
      archiveSha256 = packed.archiveSha256;
    } catch (err) {
      throw new ServiceSourcePackError(
        opts.spec.key,
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  const remoteScript = buildServiceRemoteScript(opts.spec, {
    commit,
    archiveBase64
  });
  if (archiveSha256 === null) {
    archiveSha256 = createHash("sha256").update(Buffer.from(archiveBase64, "base64")).digest("hex");
  }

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
  return { ok: true, commit, archiveSha256, outputTail: tail };
}

/** Service specs for the VPS services. */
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
    sourceDir: CHAT_WORKER_TREE,
    destDir: "/opt/chat-worker",
    container: "chat-worker",
    healthPort: 0, // no HTTP endpoint; health = container running
    codeMarker: { file: CHAT_WORKER_MARKER_FILE, marker: CHAT_WORKER_CODE_MARKER },
    extraFiles: [CHAT_WORKER_HEARTBEAT_ARCHIVE_PATH],
    missingDestEnv: "warn",
    postInstall: CHAT_WORKER_POST_INSTALL,
    afterRebuild: CHAT_WORKER_AFTER_REBUILD
  },
  "aiflow-render": {
    key: "aiflow-render",
    sourceDir: "vps/aiflow-render",
    destDir: "/opt/aiflow-render",
    container: "aiflow-render",
    healthPort: 8080,
    healthPath: "/health",
    codeMarker: { file: "actions.mjs", marker: "click_text_while_present" }
  },
  "outreach-worker": {
    key: "outreach-worker",
    sourceDir: "vps/outreach-worker",
    destDir: "/opt/outreach-worker",
    container: "outreach-worker",
    healthPort: 0, // no HTTP endpoint; health = container running (scoping: heartbeat rows in Supabase in later phases)
    codeMarker: { file: "worker.mjs", marker: "outreach-worker" }
  },
  "coworker-worker": {
    key: "coworker-worker",
    sourceDir: "vps/coworker-worker",
    destDir: "/opt/coworker-worker",
    container: "coworker-worker",
    healthPort: 0, // no HTTP endpoint; health = container running + heartbeat rows
    codeMarker: { file: "worker.mjs", marker: "coworker-worker" }
  },
  "social-post-worker": {
    key: "social-post-worker",
    sourceDir: "vps/social-post-worker",
    destDir: "/opt/social-post-worker",
    container: "social-post-worker",
    healthPort: 0, // no HTTP endpoint; health = container running + heartbeat rows
    codeMarker: { file: "worker.mjs", marker: "social-post-worker" }
  },
  "email-campaign-worker": {
    key: "email-campaign-worker",
    sourceDir: "vps/email-campaign-worker",
    destDir: "/opt/email-campaign-worker",
    container: "email-campaign-worker",
    healthPort: 0, // no HTTP endpoint; health = container running + heartbeat rows
    codeMarker: { file: "worker.mjs", marker: "email-campaign-worker" }
  }
};
