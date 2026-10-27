import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  chatWorkerRefFromArgv,
  chatWorkerRepoRoot,
  resolveChatWorkerSource,
  runGit
} from "../debug/chat-worker-redeploy-source";
import { CHAT_WORKER_CODE_MARKER } from "@/lib/vps/update-worker-command";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

/**
 * The fleet chat-worker update used to `git fetch` on each box. Full client
 * deploys remove `.git`, and the https remote has no credentials, so fetch
 * failed with exit 128. That fetch was not the last command in an `&&` list,
 * so `set -e` did not stop the script. rsync then copied the tree already
 * on the box.
 *
 * These tests pin the replacement: the tree comes from the runner's own
 * checkout of the named ref, a missing ref fails before any box is touched,
 * and the scripts that roll the worker do not ask the box to fetch.
 */

const COMMIT = "a".repeat(40);
const WORKER = `export const ${CHAT_WORKER_CODE_MARKER} = true;\n`;
const HEARTBEAT = "#!/bin/bash\necho heartbeat\n";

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
      if (spec.endsWith("worker.mjs")) return result(0, WORKER);
      if (spec.endsWith("heartbeat.sh")) return result(0, HEARTBEAT);
      return result(128, "", "fatal: path does not exist");
    }
    if (cmd === "cat-file") return result(0, "blob\n");
    if (cmd === "archive") return result(0, Buffer.from("tar-bytes"));
    if (cmd === "diff") return result(0, "");
    if (cmd === "ls-files") return result(0, "");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

describe("chatWorkerRefFromArgv", () => {
  it("defaults to origin/main, the ref the old box fetch asked GitHub for", () => {
    expect(chatWorkerRefFromArgv(["node", "update-all-vps.ts", "--dry-run"])).toBe("origin/main");
  });

  it("reads --ref when the runner names a commit it already has", () => {
    expect(chatWorkerRefFromArgv(["--ref", COMMIT, "--dry-run"])).toBe(COMMIT);
    expect(chatWorkerRefFromArgv(["--ref", "HEAD"])).toBe("HEAD");
  });

  it("rejects a missing value, an option, and anything unsafe to hand to git", () => {
    expect(() => chatWorkerRefFromArgv(["--ref"])).toThrow(/--ref requires/);
    expect(() => chatWorkerRefFromArgv(["--ref", "--dry-run"])).toThrow(/--ref requires/);
    expect(() => chatWorkerRefFromArgv(["--ref", "origin/main;touch /tmp/x"])).toThrow(/unsafe git ref/);
    expect(() => chatWorkerRefFromArgv(["--ref", "--upload-pack=evil"])).toThrow(/--ref requires/);
    expect(() => chatWorkerRefFromArgv(["--ref", "main..other"])).toThrow(/unsafe git ref/);
  });
});

describe("resolveChatWorkerSource", () => {
  it("archives the worker and the heartbeat at the commit the runner already has", () => {
    const { git, calls } = recordingGit();
    const source = resolveChatWorkerSource("origin/main", git);
    expect(source).toEqual({
      ref: "origin/main",
      commit: COMMIT,
      archiveBase64: Buffer.from("tar-bytes").toString("base64"),
      worktreeDiffers: false
    });
    expect(calls.map((args) => args.join(" "))).toEqual([
      "rev-parse --verify --end-of-options origin/main^{commit}",
      `show ${COMMIT}:vps/chat-worker/worker.mjs`,
      `cat-file -t ${COMMIT}:vps/scripts/heartbeat.sh`,
      `show ${COMMIT}:vps/scripts/heartbeat.sh`,
      `archive --format=tar ${COMMIT} vps/chat-worker vps/scripts/heartbeat.sh`,
      `diff --quiet ${COMMIT} -- vps/chat-worker vps/scripts/heartbeat.sh`,
      "ls-files --others --exclude-standard -- vps/chat-worker vps/scripts/heartbeat.sh"
    ]);
    expect(calls.some((args) => args[0] === "fetch")).toBe(false);
  });

  it("fails when the runner does not have the ref, and does not build an archive", () => {
    const { git, calls } = recordingGit({
      "rev-parse": result(128, "", "fatal: Needed a single revision")
    });
    expect(() => resolveChatWorkerSource("origin/main", git)).toThrow(
      /does not have git ref "origin\/main"[\s\S]*Refusing to deploy/
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse"]);

    const quiet = recordingGit({ "rev-parse": result(128, "", "   ") });
    expect(() => resolveChatWorkerSource("HEAD", quiet.git)).toThrow(/git rev-parse exited 128/);
  });

  it("fails when rev-parse does not return a commit sha", () => {
    const { git } = recordingGit({ "rev-parse": result(0, "not-a-sha\n") });
    expect(() => resolveChatWorkerSource("HEAD", git)).toThrow(/did not return a commit sha/);
  });

  it("fails when that commit has no worker source, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(128, "", "fatal: path does not exist")
    });
    expect(() => resolveChatWorkerSource("HEAD", git)).toThrow(
      new RegExp(`${COMMIT} has no vps/chat-worker/worker.mjs`)
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse", "show"]);
  });

  it("fails when the committed worker is missing its code marker, before archiving", () => {
    const { git, calls } = recordingGit({ show: result(0, "no marker here\n") });
    expect(() => resolveChatWorkerSource("HEAD", git)).toThrow(/missing its code marker/);
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when the heartbeat is not a blob or is empty, before archiving", () => {
    const missing = recordingGit({ "cat-file": result(128, "", "fatal: not a valid object") });
    expect(() => resolveChatWorkerSource("HEAD", missing.git)).toThrow(/has no vps\/scripts\/heartbeat.sh blob/);
    expect(missing.calls.map((args) => args[0])).not.toContain("archive");

    const tree = recordingGit({ "cat-file": result(0, "tree\n") });
    expect(() => resolveChatWorkerSource("HEAD", tree.git)).toThrow(/has no vps\/scripts\/heartbeat.sh blob/);

    const empty = recordingGit({
      show: result(0, "")
    });
    const git: GitRunner = (args) => {
      if (args[0] === "show" && String(args[1]).endsWith("worker.mjs")) return result(0, WORKER);
      if (args[0] === "show" && String(args[1]).endsWith("heartbeat.sh")) return result(0, "");
      return empty.git(args);
    };
    expect(() => resolveChatWorkerSource("HEAD", git)).toThrow(/heartbeat.sh is empty/);
  });

  it("fails when git archive returns nothing", () => {
    const { git } = recordingGit({ archive: result(0, Buffer.alloc(0)) });
    expect(() => resolveChatWorkerSource("HEAD", git)).toThrow(/git archive/);
    const failed = recordingGit({ archive: result(1, Buffer.alloc(0), "fatal: not a tree") });
    expect(() => resolveChatWorkerSource("HEAD", failed.git)).toThrow(/not a tree/);
  });

  it("reports a dirty working tree without shipping it", () => {
    const dirty = recordingGit({ diff: result(1, "") });
    expect(resolveChatWorkerSource("HEAD", dirty.git).worktreeDiffers).toBe(true);
    const untracked = recordingGit({
      "ls-files": result(0, "vps/chat-worker/scratch.mjs\n")
    });
    expect(resolveChatWorkerSource("HEAD", untracked.git).worktreeDiffers).toBe(true);
  });

  it("fails when the working-tree comparison itself fails", () => {
    const diff = recordingGit({ diff: result(129, "", "bad diff") });
    expect(() => resolveChatWorkerSource("HEAD", diff.git)).toThrow(/working tree/);
    const quiet = recordingGit({ diff: result(2, "", "   ") });
    expect(() => resolveChatWorkerSource("HEAD", quiet.git)).toThrow(/exit 2/);
    const untracked = recordingGit({ "ls-files": result(1, "", "bad ls") });
    expect(() => resolveChatWorkerSource("HEAD", untracked.git)).toThrow(/untracked/);
    const quietLs = recordingGit({ "ls-files": result(1, "", "   ") });
    expect(() => resolveChatWorkerSource("HEAD", quietLs.git)).toThrow(/exit 1/);
  });

  it("refuses an unsafe ref before running git", () => {
    const { git, calls } = recordingGit();
    expect(() => resolveChatWorkerSource("origin/main && true", git)).toThrow(/unsafe git ref/);
    expect(calls).toEqual([]);
  });

  it("reads the real checkout: the archive is git archive of that commit, not the box", () => {
    const root = chatWorkerRepoRoot();
    const source = resolveChatWorkerSource("HEAD", runGit(root));
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.ref).toBe("HEAD");
    const expected = execFileSync(
      "git",
      ["archive", "--format=tar", source.commit, "vps/chat-worker", "vps/scripts/heartbeat.sh"],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 }
    );
    expect(Buffer.from(source.archiveBase64, "base64").equals(expected)).toBe(true);
  });

  it("fails for real when the named ref is not in this checkout", () => {
    expect(() =>
      resolveChatWorkerSource("not-a-real-ref-chat-worker-5eed", runGit(chatWorkerRepoRoot()))
    ).toThrow(/Refusing to deploy/);
  });
});

describe("chat-worker roll scripts", () => {
  it("update-all resolves the ref before SSH and does not fetch on the box", () => {
    const text = readFileSync(join(__dirname, "../debug/update-all-vps.ts"), "utf8");
    const resolveAt = text.indexOf("resolveChatWorkerSource");
    const keysAt = text.indexOf("listActiveVpsSshKeys");
    expect(resolveAt).toBeGreaterThan(-1);
    expect(keysAt).toBeGreaterThan(resolveAt);
    expect(text).toContain("redeployVpsService");
    expect(text).toContain("--dry-run");
    expect(text).toContain("skipping SSH");
    expect(text).not.toMatch(/git -C/);
    expect(text).not.toMatch(/\bgit\s+fetch\b/);
    expect(text).not.toContain("UPDATE_WORKER_REMOTE");
    expect(text).not.toContain("/opt/newcoworker-repo"); // pragma: allowlist secret
  });

  it("deploy-worker resolves the ref before SSH and keeps a dry-run", () => {
    const text = readFileSync(join(__dirname, "../debug/deploy-worker.ts"), "utf8");
    const resolveAt = text.indexOf("resolveChatWorkerSource");
    const keyAt = text.indexOf("getActiveVpsSshKeyForBusiness");
    expect(resolveAt).toBeGreaterThan(-1);
    expect(keyAt).toBeGreaterThan(resolveAt);
    expect(text).toContain("redeployVpsService");
    expect(text).toContain("--dry-run");
    expect(text).toContain("skipping SSH");
    expect(text).not.toMatch(/git -C/);
    expect(text).not.toMatch(/\bgit\s+fetch\b/);
    expect(text).not.toContain("UPDATE_WORKER_REMOTE");
  });
});

describe("runGit", () => {
  it("returns a non-zero status when git cannot run in that directory", () => {
    const ran = runGit("/nonexistent/chat-worker-redeploy-root")(["rev-parse", "HEAD"]);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr.length).toBeGreaterThan(0);
  });

  it("can extract the archived tree with tar, the same way the box will", () => {
    const source = resolveChatWorkerSource("HEAD", runGit(chatWorkerRepoRoot()));
    const worker = spawnSync("tar", ["-xO", "-f", "-", "vps/chat-worker/worker.mjs"], {
      input: Buffer.from(source.archiveBase64, "base64"),
      maxBuffer: 16 * 1024 * 1024
    });
    expect(worker.status).toBe(0);
    expect(worker.stdout.toString("utf8")).toContain(CHAT_WORKER_CODE_MARKER);
    const heartbeat = spawnSync("tar", ["-xO", "-f", "-", "vps/scripts/heartbeat.sh"], {
      input: Buffer.from(source.archiveBase64, "base64"),
      maxBuffer: 16 * 1024 * 1024
    });
    expect(heartbeat.status).toBe(0);
    expect(heartbeat.stdout.toString("utf8").length).toBeGreaterThan(0);
  });
});
