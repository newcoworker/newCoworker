/**
 * Pack `vps/` from this deployment's files.
 *
 * A Vercel function has no git checkout, so the full client redeploy cannot
 * `git archive`. The traced `vps/` tree is the same source the per-service
 * redeploys already ship. node_modules, dist, .git, and .env stay out.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { packUstar, type UstarEntry } from "@/lib/vps/ustar";

const SCHEMA_MARKERS = ["phone_unreachable_at", "phone_unreachable_reason"] as const;
const EXCLUDE_SEGMENTS = new Set(["node_modules", "dist", ".git", ".env"]);

export type DeployBundle = {
  commit: string;
  /** "git" when VERCEL_GIT_COMMIT_SHA is present, otherwise a hash of the archive. */
  commitLabel: "git" | "bundle";
  archiveBase64: string;
  archiveSha256: string;
};

function resolveBundleCommit(
  env: NodeJS.ProcessEnv,
  archiveSha256: string
): { commit: string; commitLabel: "git" | "bundle" } {
  const sha = (env.VERCEL_GIT_COMMIT_SHA ?? "").trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(sha)) return { commit: sha, commitLabel: "git" };
  return { commit: archiveSha256.slice(0, 40), commitLabel: "bundle" };
}

function isExcluded(name: string): boolean {
  return EXCLUDE_SEGMENTS.has(name);
}

async function collect(absDir: string, archivePath: string, entries: UstarEntry[]): Promise<void> {
  const lst = await fs.lstat(absDir);
  const mtime = Math.floor(lst.mtimeMs / 1000);
  if (lst.isDirectory()) {
    entries.push({ path: archivePath, mode: lst.mode & 0o7777, mtime });
    const names = await fs.readdir(absDir);
    for (const name of names) {
      if (isExcluded(name)) continue;
      await collect(path.join(absDir, name), `${archivePath}/${name}`, entries);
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
    data: await fs.readFile(absDir)
  });
}

export async function packDeployClientTree(vpsDir: string, env: NodeJS.ProcessEnv): Promise<DeployBundle> {
  const schemaPath = path.join(vpsDir, "data-api", "schema.sql");
  const deployPath = path.join(vpsDir, "scripts", "deploy-client.sh");
  let schema = "";
  try {
    schema = await fs.readFile(schemaPath, "utf8");
  } catch {
    throw new Error(
      "vps/data-api/schema.sql is not in this deployment bundle. " +
        "Check next.config.ts outputFileTracingIncludes for the admin ops worker."
    );
  }
  for (const marker of SCHEMA_MARKERS) {
    if (!schema.includes(marker)) {
      throw new Error(`bundled data-api schema is missing ${marker}`);
    }
  }
  try {
    await fs.access(deployPath);
  } catch {
    throw new Error("vps/scripts/deploy-client.sh is not in this deployment bundle");
  }

  const entries: UstarEntry[] = [];
  await collect(vpsDir, "vps", entries);
  if (!entries.some((entry) => entry.data !== undefined)) {
    throw new Error("packed vps archive is empty");
  }
  const archive = packUstar(entries);
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const { commit, commitLabel } = resolveBundleCommit(env, archiveSha256);
  return {
    commit,
    commitLabel,
    archiveBase64: archive.toString("base64"),
    archiveSha256
  };
}

export function deployClientBundleDir(): string {
  return path.join(process.cwd(), "vps");
}
