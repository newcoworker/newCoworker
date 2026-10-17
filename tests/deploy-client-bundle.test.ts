import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployClientBundleDir, packDeployClientTree } from "@/lib/vps/deploy-client-bundle";

const SCHEMA = "create table x (phone_unreachable_at timestamptz, phone_unreachable_reason text);\n";

function env(partial: Record<string, string> = {}): NodeJS.ProcessEnv {
  return partial as unknown as NodeJS.ProcessEnv;
}
const dirs: string[] = [];

async function tree(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "deploy-bundle-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "data-api"), { recursive: true });
  await mkdir(path.join(dir, "scripts"), { recursive: true });
  await writeFile(path.join(dir, "data-api", "schema.sql"), SCHEMA);
  await writeFile(path.join(dir, "scripts", "deploy-client.sh"), "#!/bin/sh\necho ok\n");
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("packDeployClientTree", () => {
  it("refuses a bundle with no schema, a stale schema, or no deploy script", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "deploy-bundle-"));
    dirs.push(empty);
    await expect(packDeployClientTree(empty, env())).rejects.toThrow(/schema.sql/);

    const missingMarker = await tree();
    await writeFile(path.join(missingMarker, "data-api", "schema.sql"), "phone_unreachable_at only\n");
    await expect(packDeployClientTree(missingMarker, env())).rejects.toThrow(/phone_unreachable_reason/);

    const noScript = await tree();
    await rm(path.join(noScript, "scripts", "deploy-client.sh"));
    await expect(packDeployClientTree(noScript, env())).rejects.toThrow(/deploy-client.sh/);
  });

  it("refuses an archive that collected no files", async () => {
    const dir = await tree();
    vi.spyOn(fs, "readdir").mockResolvedValue([] as never);
    await expect(packDeployClientTree(dir, env())).rejects.toThrow(/empty/);
  });

  it("refuses a symlink and skips excluded directories", async () => {
    const linked = await tree();
    await symlink("/etc/hostname", path.join(linked, "link"));
    await expect(packDeployClientTree(linked, env())).rejects.toThrow(/non-regular/);

    const dir = await tree();
    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await writeFile(path.join(dir, "node_modules", "SECRET_EXCLUDED_FILE"), "do-not-pack");
    await mkdir(path.join(dir, "chat-worker"), { recursive: true });
    await writeFile(path.join(dir, "chat-worker", "index.js"), "keep-me");
    const bundled = await packDeployClientTree(dir, env());
    expect(bundled.commitLabel).toBe("bundle");
    expect(bundled.commit).toHaveLength(40);
    const bundle = await packDeployClientTree(dir, env({ VERCEL_GIT_COMMIT_SHA: `  ${"D".repeat(40)}  ` }));
    const archive = Buffer.from(bundle.archiveBase64, "base64").toString("utf8");
    expect(archive).not.toContain("SECRET_EXCLUDED_FILE");
    expect(archive).toContain("keep-me");
    expect(bundle.commitLabel).toBe("git");
    expect(bundle.commit).toBe("d".repeat(40));
    expect(bundle.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("points at the vps directory in this checkout", () => {
    expect(deployClientBundleDir()).toBe(path.join(process.cwd(), "vps"));
  });
});
