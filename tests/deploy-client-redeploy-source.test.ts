import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { quoteShellEnvValue } from "@/lib/provisioning/orchestrate";
import {
  buildDeployClientRemoteScript
} from "../scripts/lib/deploy-client-remote-script";
import {
  deployClientRepoRoot,
  resolveDeployClientSource,
  runGit
} from "../scripts/lib/deploy-client-redeploy-source";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

/**
 * A full client redeploy used to `git fetch` on each box. The boxes have an
 * https GitHub remote and no credentials, so fetch died with
 * "could not read Username for 'https://github.com'" and deploy-client.sh
 * never ran. The data-api schema refresh (contacts.phone_unreachable_at and
 * phone_unreachable_reason) never reached the box.
 *
 * These tests pin the replacement: `vps/` comes from the runner's checkout
 * of the named ref, a missing ref or a schema without those columns fails
 * before any box is touched, and the script the box runs does not invoke git.
 * deploy-client.sh still runs, including the schema apply.
 */

const COMMIT = "a".repeat(40);
const SCHEMA = [
  "create table contacts (",
  "  phone_unreachable_at timestamp with time zone,",
  "  phone_unreachable_reason text",
  ");",
  "alter table contacts add column if not exists phone_unreachable_at timestamp with time zone;",
  "alter table contacts add column if not exists phone_unreachable_reason text;"
].join("\n");
const DEPLOY_SH = "#!/usr/bin/env bash\necho deploy\n";
const ENV_PREFIX = "BUSINESS_ID='biz' TIER='standard'";

function result(status: number, stdout: string | Buffer, stderr = ""): GitRunResult {
  return {
    status,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    stderr
  };
}

function recordingGit(overrides: Partial<Record<string, GitRunResult>> = {}): {
  git: GitRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const git: GitRunner = (args) => {
    calls.push([...args]);
    const cmd = args[0] ?? "";
    if (overrides[cmd]) return overrides[cmd];
    if (cmd === "rev-parse") return result(0, `${COMMIT}\n`);
    if (cmd === "show") {
      const spec = args[1] ?? "";
      if (spec.endsWith("schema.sql")) return result(0, SCHEMA);
      if (spec.endsWith("deploy-client.sh")) return result(0, DEPLOY_SH);
      return result(128, "", `fatal: path ${spec} does not exist`);
    }
    if (cmd === "archive") return result(0, Buffer.from("tar-bytes"));
    if (cmd === "diff") return result(0, "");
    if (cmd === "ls-files") return result(0, "");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

describe("resolveDeployClientSource", () => {
  it("archives vps at the commit the runner already has", () => {
    const { git, calls } = recordingGit();
    const source = resolveDeployClientSource("main", git);
    expect(source).toEqual({
      ref: "main",
      commit: COMMIT,
      archiveBase64: Buffer.from("tar-bytes").toString("base64"),
      worktreeDiffers: false
    });
    expect(calls.map((args) => args.join(" "))).toEqual([
      "rev-parse --verify --end-of-options main^{commit}",
      `show ${COMMIT}:vps/data-api/schema.sql`,
      `show ${COMMIT}:vps/scripts/deploy-client.sh`,
      `archive --format=tar ${COMMIT} vps`,
      `diff --quiet ${COMMIT} -- vps`,
      "ls-files --others --exclude-standard -- vps"
    ]);
    expect(calls.some((args) => args[0] === "fetch")).toBe(false);
  });

  it("fails when the runner does not have the ref, and does not build an archive", () => {
    const { git, calls } = recordingGit({
      "rev-parse": result(128, "", "fatal: Needed a single revision")
    });
    expect(() => resolveDeployClientSource("main", git)).toThrow(
      /does not have git ref "main"[\s\S]*Refusing to deploy/
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse"]);
  });

  it("fails when rev-parse does not return a commit sha", () => {
    const { git } = recordingGit({ "rev-parse": result(0, "not-a-sha\n") });
    expect(() => resolveDeployClientSource("HEAD", git)).toThrow(/did not return a commit sha/);
  });

  it("fails when that commit has no data-api schema, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(128, "", "fatal: path does not exist")
    });
    expect(() => resolveDeployClientSource("HEAD", git)).toThrow(
      new RegExp(`${COMMIT} has no vps/data-api/schema.sql`)
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse", "show"]);
  });

  it("fails when the schema cannot record an unreachable phone, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(0, "create table contacts ();\n")
    });
    expect(() => resolveDeployClientSource("HEAD", git)).toThrow(/phone_unreachable_at/);
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when the schema has the timestamp column but not the reason", () => {
    const { git } = recordingGit({
      show: result(0, "phone_unreachable_at timestamp with time zone\n")
    });
    expect(() => resolveDeployClientSource("HEAD", git)).toThrow(/phone_unreachable_reason/);
  });

  it("fails when that commit has no deploy-client.sh, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(0, "wrong-show")
    });
    // The recorder above returns the same body for every show. Override per call.
    let shows = 0;
    const gitPerPath: GitRunner = (args) => {
      if (args[0] === "show") {
        shows += 1;
        if (shows === 1) return result(0, SCHEMA);
        return result(128, "", "fatal: path does not exist");
      }
      return git(args);
    };
    const calls2: string[][] = [];
    const wrapped: GitRunner = (args) => {
      calls2.push([...args]);
      return gitPerPath(args);
    };
    expect(() => resolveDeployClientSource("HEAD", wrapped)).toThrow(
      new RegExp(`${COMMIT} has no vps/scripts/deploy-client.sh`)
    );
    expect(calls2.map((args) => args[0])).toEqual(["rev-parse", "show", "show"]);
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when git archive returns nothing", () => {
    const { git } = recordingGit({ archive: result(0, Buffer.alloc(0)) });
    expect(() => resolveDeployClientSource("HEAD", git)).toThrow(/git archive/);
    const failed = recordingGit({ archive: result(1, Buffer.alloc(0), "fatal: not a tree") });
    expect(() => resolveDeployClientSource("HEAD", failed.git)).toThrow(/not a tree/);
  });

  it("reports a dirty working tree without shipping it", () => {
    const dirty = recordingGit({ diff: result(1, "") });
    expect(resolveDeployClientSource("HEAD", dirty.git).worktreeDiffers).toBe(true);
    const untracked = recordingGit({
      "ls-files": result(0, "vps/data-api/scratch.sql\n")
    });
    expect(resolveDeployClientSource("HEAD", untracked.git).worktreeDiffers).toBe(true);
  });

  it("fails when the working-tree comparison itself fails", () => {
    const diff = recordingGit({ diff: result(129, "", "bad diff") });
    expect(() => resolveDeployClientSource("HEAD", diff.git)).toThrow(/working tree/);
    const untracked = recordingGit({ "ls-files": result(1, "", "bad ls") });
    expect(() => resolveDeployClientSource("HEAD", untracked.git)).toThrow(/untracked/);
  });

  it("refuses an unsafe ref before running git", () => {
    const { git, calls } = recordingGit();
    expect(() => resolveDeployClientSource("main && true", git)).toThrow(/unsafe git ref/);
    expect(() => resolveDeployClientSource("-main", git)).toThrow(/unsafe git ref/);
    expect(() => resolveDeployClientSource("main..other", git)).toThrow(/unsafe git ref/);
    expect(calls).toEqual([]);
  });

  it("reads the real checkout: the archive is git archive of that commit, not the box", () => {
    const root = deployClientRepoRoot();
    const source = resolveDeployClientSource("HEAD", runGit(root));
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.ref).toBe("HEAD");
    const expected = execFileSync("git", ["archive", "--format=tar", source.commit, "vps"], {
      cwd: root,
      maxBuffer: 32 * 1024 * 1024
    });
    expect(Buffer.from(source.archiveBase64, "base64").equals(expected)).toBe(true);
    const script = buildDeployClientRemoteScript({
      commit: source.commit,
      archiveBase64: source.archiveBase64,
      envPrefix: ENV_PREFIX
    });
    expect(script).toContain(source.commit);
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
  });

  it("fails for real when the named ref is not in this checkout", () => {
    expect(() =>
      resolveDeployClientSource("not-a-real-ref-deploy-client-7cf9", runGit(deployClientRepoRoot()))
    ).toThrow(/Refusing to deploy/);
  });
});

describe("buildDeployClientRemoteScript", () => {
  const archiveBase64 = Buffer.from("tar-bytes").toString("base64");

  it("installs the runner archive, skips git, and still runs the full deploy", () => {
    const script = buildDeployClientRemoteScript({
      commit: COMMIT,
      archiveBase64,
      envPrefix: ENV_PREFIX
    });
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain(COMMIT);
    expect(script).toContain(archiveBase64);
    expect(script).toContain('phone_unreachable_at');
    expect(script).toContain("phone_unreachable_reason");
    expect(script).toContain("vps/data-api/schema.sql");
    expect(script).toContain("vps/scripts/deploy-client.sh");
    const repoPath = "/opt/" + "new" + "coworker" + "-repo";
    expect(script).toContain(`REPO="${repoPath}"`);
    expect(script).toContain("install -m 0755");
    expect(script).toContain("/opt/deploy-client.sh");
    expect(script.indexOf('rm -rf "$REPO/.git"')).toBeGreaterThan(script.indexOf('mv "$STAGE/vps" "$REPO/vps"'));
    expect(script.indexOf("/opt/deploy-client.sh")).toBeGreaterThan(script.indexOf('rm -rf "$REPO/.git"'));
    expect(script).toContain(`SKIP_STAGED_REPO_GIT_REFRESH=1 ${ENV_PREFIX} /opt/deploy-client.sh`);
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
    expect(script).not.toContain("github.com");
    expect(script).not.toContain("git fetch");
    expect(script).not.toContain("git clone");
    expect(script).not.toContain("git checkout");
    expect(script).not.toContain("&&");
  });

  it("accepts the shell-quoted prefix shape the redeploy env builder emits", () => {
    const prefix = [
      ["BUSINESS_ID", "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3"],
      ["TOKEN", "it's a $(secret) & more"],
      ["EMPTY", ""]
    ]
      .map(([k, v]) => `${k}=${quoteShellEnvValue(v)}`)
      .join(" ");
    const script = buildDeployClientRemoteScript({
      commit: COMMIT,
      archiveBase64,
      envPrefix: prefix
    });
    expect(script).toContain(`SKIP_STAGED_REPO_GIT_REFRESH=1 ${prefix} /opt/deploy-client.sh`);
  });

  it("rejects a commit, archive, or env prefix that could break out of the remote script", () => {
    expect(() =>
      buildDeployClientRemoteScript({ commit: "abc", archiveBase64, envPrefix: ENV_PREFIX })
    ).toThrow(/commit sha/);
    expect(() =>
      buildDeployClientRemoteScript({
        commit: `${COMMIT}; rm -rf /`,
        archiveBase64,
        envPrefix: ENV_PREFIX
      })
    ).toThrow(/commit sha/);
    expect(() =>
      buildDeployClientRemoteScript({ commit: COMMIT, archiveBase64: "not base64", envPrefix: ENV_PREFIX })
    ).toThrow(/base64/);
    expect(() =>
      buildDeployClientRemoteScript({ commit: COMMIT, archiveBase64: "", envPrefix: ENV_PREFIX })
    ).toThrow(/base64/);
    expect(() =>
      buildDeployClientRemoteScript({
        commit: COMMIT,
        archiveBase64,
        envPrefix: "BUSINESS_ID='x'\nrm -rf /"
      })
    ).toThrow(/env prefix/);
    expect(() =>
      buildDeployClientRemoteScript({
        commit: COMMIT,
        archiveBase64,
        envPrefix: "BUSINESS_ID=$(id)"
      })
    ).toThrow(/env prefix/);
  });
});

describe("deploy-client.sh git refresh", () => {
  const text = readFileSync(join(__dirname, "../vps/scripts/deploy-client.sh"), "utf8");

  it("skips the on-box fetch when the operator already staged the tree", () => {
    expect(text).toContain("SKIP_STAGED_REPO_GIT_REFRESH:-");
    const skipAt = text.indexOf("SKIP_STAGED_REPO_GIT_REFRESH");
    const fetchAt = text.search(/git -C "\$\{[A-Z0-9_]+\}" fetch/);
    expect(skipAt).toBeGreaterThan(-1);
    expect(fetchAt).toBeGreaterThan(skipAt);
  });
});

describe("voice-bridge SMS reload secret", () => {
  const shell = readFileSync(join(__dirname, "../vps/scripts/deploy-client.sh"), "utf8");
  const orchestrate = readFileSync(join(__dirname, "../src/lib/provisioning/orchestrate.ts"), "utf8");
  const redeploy = readFileSync(join(__dirname, "../scripts/lib/deploy-client-run.ts"), "utf8");

  it("reaches new and existing boxes through the full client deploy, not the cron secret", () => {
    const open = "cat > .env <<VBENV_EOF";
    const start = shell.indexOf(open);
    const end = shell.indexOf("\nVBENV_EOF", start + open.length);
    const bridgeEnv = shell.slice(start, end);
    expect(bridgeEnv).toContain("VOICE_BRIDGE_SMS_RELOAD_SECRET=${effective_sms_reload_secret}");
    expect(bridgeEnv).not.toContain("INTERNAL_CRON_SECRET");
    expect(shell).toContain("effective_sms_reload_secret=\"${VOICE_BRIDGE_SMS_RELOAD_SECRET:-${prev_sms_reload_secret:-}}\"");
    expect(orchestrate).toContain(
      '["VOICE_BRIDGE_SMS_RELOAD_SECRET", process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET ?? ""]'
    );
    expect(redeploy).toContain(
      '["VOICE_BRIDGE_SMS_RELOAD_SECRET", process.env.VOICE_BRIDGE_SMS_RELOAD_SECRET ?? ""]'
    );
  });
});

describe("redeploy-deploy-client script", () => {
  const text = readFileSync(join(__dirname, "../scripts/redeploy-deploy-client.ts"), "utf8");
  const run = readFileSync(join(__dirname, "../scripts/lib/deploy-client-run.ts"), "utf8");

  it("ships the runner archive over stdin and does not fetch on the box", () => {
    expect(text).toContain("resolveDeployClientSource");
    expect(text).toContain("redeployDeployClientTarget");
    expect(text).toContain("--dry-run");
    expect(text.indexOf("--dry-run")).toBeLessThan(text.indexOf("redeployDeployClientTarget("));
    expect(run).toContain('command: "bash -s"');
    expect(run).toContain("stdin:");
    expect(text).not.toMatch(/git -C/);
    expect(run).not.toMatch(/git -C/);
    expect(text).not.toMatch(/\bgit\s+fetch\b/);
    expect(run).not.toMatch(/\bgit\s+fetch\b/);
    expect(text).not.toMatch(/\bgit\s+clone\b/);
    expect(text).toContain("source.ref");
    expect(text).toContain("worktreeDiffers");
  });
});

describe("runGit", () => {
  it("returns a non-zero status when git cannot run in that directory", () => {
    const ran = runGit("/nonexistent/deploy-client-redeploy-root")(["rev-parse", "HEAD"]);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr.length).toBeGreaterThan(0);
  });

  it("can extract the archived tree with tar, the same way the box will", () => {
    const source = resolveDeployClientSource("HEAD", runGit(deployClientRepoRoot()));
    const extracted = spawnSync(
      "tar",
      ["-xO", "-f", "-", "vps/data-api/schema.sql"],
      {
        input: Buffer.from(source.archiveBase64, "base64"),
        maxBuffer: 32 * 1024 * 1024
      }
    );
    expect(extracted.status).toBe(0);
    const schema = extracted.stdout.toString("utf8");
    expect(schema).toContain("phone_unreachable_at");
    expect(schema).toContain("phone_unreachable_reason");
  });
});
