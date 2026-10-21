import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aiflowRenderRefFromArgv,
  aiflowRenderRepoRoot,
  buildAiflowRenderRemoteScript,
  resolveAiflowRenderSource,
  runGit
} from "../debug/aiflow-render-redeploy-source";

type GitRunResult = {
  status: number;
  stdout: Buffer;
  stderr: string;
};

type GitRunner = (args: readonly string[]) => GitRunResult;

/**
 * The render redeploy used to `git fetch` on each box. Full client deploys
 * remove `.git`, and the https remote has no credentials, so that fetch
 * failed and the container stayed on the old tree. These tests pin the
 * replacement: the tree comes from the runner's checkout, a missing ref or a
 * tree without the announcement dismisser fails before any box is touched,
 * and the script the box runs does not invoke git.
 */

const COMMIT = "b".repeat(40);
const ACTIONS =
  "export async function dismissReferralExchangeAnnouncements(page) {\n  return page;\n}\n";
const SERVER = "async function dismissAnnouncementsBeforeCapture(page) {\n  return page;\n}\n";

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
      if (spec.endsWith("actions.mjs")) return result(0, ACTIONS);
      if (spec.endsWith("server.mjs")) return result(0, SERVER);
      return result(128, "", "fatal: path does not exist");
    }
    if (cmd === "archive") return result(0, Buffer.from("tar-bytes"));
    if (cmd === "diff") return result(0, "");
    if (cmd === "ls-files") return result(0, "");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

describe("aiflowRenderRefFromArgv", () => {
  it("defaults to origin/main, the ref the old box fetch asked GitHub for", () => {
    expect(aiflowRenderRefFromArgv(["node", "redeploy-aiflow-render.ts", "--all", "--dry-run"])).toBe(
      "origin/main"
    );
  });

  it("reads --ref when the runner names a commit it already has", () => {
    expect(aiflowRenderRefFromArgv(["--ref", COMMIT, "--all"])).toBe(COMMIT);
    expect(aiflowRenderRefFromArgv(["--ref", "HEAD"])).toBe("HEAD");
  });

  it("rejects a missing value, an option, and anything unsafe to hand to git", () => {
    expect(() => aiflowRenderRefFromArgv(["--ref"])).toThrow(/--ref requires/);
    expect(() => aiflowRenderRefFromArgv(["--ref", "--dry-run"])).toThrow(/--ref requires/);
    expect(() => aiflowRenderRefFromArgv(["--ref", "origin/main;touch /tmp/x"])).toThrow(
      /unsafe git ref/
    );
    expect(() => aiflowRenderRefFromArgv(["--ref", "main..other"])).toThrow(/unsafe git ref/);
  });
});

describe("resolveAiflowRenderSource", () => {
  it("archives vps/aiflow-render at the commit the runner already has", () => {
    const { git, calls } = recordingGit();
    const source = resolveAiflowRenderSource("origin/main", git);
    expect(source).toEqual({
      ref: "origin/main",
      commit: COMMIT,
      archiveBase64: Buffer.from("tar-bytes").toString("base64"),
      worktreeDiffers: false
    });
    expect(calls.map((args) => args.join(" "))).toEqual([
      "rev-parse --verify --end-of-options origin/main^{commit}",
      `show ${COMMIT}:vps/aiflow-render/actions.mjs`,
      `show ${COMMIT}:vps/aiflow-render/server.mjs`,
      `archive --format=tar ${COMMIT} vps/aiflow-render`,
      `diff --quiet ${COMMIT} -- vps/aiflow-render`,
      "ls-files --others --exclude-standard -- vps/aiflow-render"
    ]);
    expect(calls.some((args) => args[0] === "fetch")).toBe(false);
  });

  it("fails when the runner does not have the ref, and does not build an archive", () => {
    const { git, calls } = recordingGit({
      "rev-parse": result(128, "", "fatal: Needed a single revision")
    });
    expect(() => resolveAiflowRenderSource("origin/main", git)).toThrow(
      /does not have git ref "origin\/main"[\s\S]*Refusing to deploy/
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse"]);
  });

  it("fails when rev-parse does not return a commit sha", () => {
    const { git } = recordingGit({ "rev-parse": result(0, "not-a-sha\n") });
    expect(() => resolveAiflowRenderSource("HEAD", git)).toThrow(/did not return a commit sha/);
  });

  it("fails when that commit has no render source, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(128, "", "fatal: path does not exist")
    });
    expect(() => resolveAiflowRenderSource("HEAD", git)).toThrow(
      new RegExp(`${COMMIT} has no vps/aiflow-render/actions.mjs`)
    );
    expect(calls.map((args) => args[0])).toEqual(["rev-parse", "show"]);
  });

  it("fails when the committed render service does not dismiss announcements, before archiving", () => {
    const { git, calls } = recordingGit({
      show: result(0, "export function click_text_while_present() {}\n")
    });
    expect(() => resolveAiflowRenderSource("HEAD", git)).toThrow(
      /does not dismiss ReferralExchange announcements/
    );
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when server.mjs does not dismiss before capture, before archiving", () => {
    const { git, calls } = recordingGit();
    const gitServer: GitRunner = (args) => {
      calls.push([...args]);
      if (args[0] === "show" && String(args[1]).endsWith("server.mjs")) {
        return result(0, "export function captureScreenshot() {}\n");
      }
      return git(args);
    };
    expect(() => resolveAiflowRenderSource("HEAD", gitServer)).toThrow(
      /does not dismiss announcements before the lead screenshot/
    );
    expect(calls.map((args) => args[0])).not.toContain("archive");
  });

  it("fails when git archive returns nothing", () => {
    const { git } = recordingGit({ archive: result(0, Buffer.alloc(0)) });
    expect(() => resolveAiflowRenderSource("HEAD", git)).toThrow(/git archive/);
    const failed = recordingGit({ archive: result(1, Buffer.alloc(0), "fatal: not a tree") });
    expect(() => resolveAiflowRenderSource("HEAD", failed.git)).toThrow(/not a tree/);
  });

  it("reports a dirty working tree without shipping it", () => {
    const dirty = recordingGit({ diff: result(1, "") });
    expect(resolveAiflowRenderSource("HEAD", dirty.git).worktreeDiffers).toBe(true);
    const untracked = recordingGit({
      "ls-files": result(0, "vps/aiflow-render/scratch.mjs\n")
    });
    expect(resolveAiflowRenderSource("HEAD", untracked.git).worktreeDiffers).toBe(true);
  });

  it("fails when the working-tree comparison itself fails", () => {
    const diff = recordingGit({ diff: result(129, "", "bad diff") });
    expect(() => resolveAiflowRenderSource("HEAD", diff.git)).toThrow(/working tree/);
    const untracked = recordingGit({ "ls-files": result(1, "", "bad ls") });
    expect(() => resolveAiflowRenderSource("HEAD", untracked.git)).toThrow(/untracked/);
  });

  it("refuses an unsafe ref before running git", () => {
    const { git, calls } = recordingGit();
    expect(() => resolveAiflowRenderSource("origin/main && true", git)).toThrow(/unsafe git ref/);
    expect(calls).toEqual([]);
  });

  it("reads the real checkout: the archive is git archive of that commit, not the box", () => {
    const root = aiflowRenderRepoRoot();
    const source = resolveAiflowRenderSource("HEAD", runGit(root));
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.ref).toBe("HEAD");
    const expected = execFileSync(
      "git",
      ["archive", "--format=tar", source.commit, "vps/aiflow-render"],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 }
    );
    expect(Buffer.from(source.archiveBase64, "base64").equals(expected)).toBe(true);
    const script = buildAiflowRenderRemoteScript(source);
    expect(script).toContain(source.commit);
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
  });

  it("fails for real when the named ref is not in this checkout", () => {
    expect(() =>
      resolveAiflowRenderSource("not-a-real-ref-aiflow-render-5eed", runGit(aiflowRenderRepoRoot()))
    ).toThrow(/Refusing to deploy/);
  });
});

describe("buildAiflowRenderRemoteScript", () => {
  const archiveBase64 = Buffer.from("tar-bytes").toString("base64");

  it("installs the runner archive, checks the dismisser, and never asks the box to fetch", () => {
    const script = buildAiflowRenderRemoteScript({ commit: COMMIT, archiveBase64 });
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain(COMMIT);
    expect(script).toContain(archiveBase64);
    expect(script).toContain("dismissReferralExchangeAnnouncements");
    expect(script).toContain("dismissAnnouncementsBeforeCapture");
    expect(script).toContain("--exclude .env");
    expect(script).toContain("--exclude node_modules");
    expect(script).toContain("docker compose up -d --build --force-recreate");
    expect(script).toContain("http://127.0.0.1:8080/health");
    expect(script).toContain('"$DEST/.env"');
    expect(script.split("\n").some((line) => /^\s*git\b/.test(line))).toBe(false);
    expect(script).not.toContain("github.com");
    expect(script).not.toContain("/opt/[REDACTED]-repo");
    expect(script).not.toContain("&&");
  });

  it("rejects a commit or archive that could break out of the remote script", () => {
    expect(() => buildAiflowRenderRemoteScript({ commit: "abc", archiveBase64 })).toThrow(
      /commit sha/
    );
    expect(() =>
      buildAiflowRenderRemoteScript({ commit: `${COMMIT}; rm -rf /`, archiveBase64 })
    ).toThrow(/commit sha/);
    expect(() =>
      buildAiflowRenderRemoteScript({ commit: COMMIT, archiveBase64: "not base64" })
    ).toThrow(/base64/);
    expect(() => buildAiflowRenderRemoteScript({ commit: COMMIT, archiveBase64: "" })).toThrow(
      /base64/
    );
  });
});

describe("redeploy-aiflow-render script", () => {
  const text = readFileSync(join(__dirname, "../debug/redeploy-aiflow-render.ts"), "utf8");

  it("ships the runner archive over stdin and does not fetch on the box", () => {
    expect(text).toContain("resolveAiflowRenderSource");
    expect(text).toContain('command: "bash -s"');
    expect(text).toContain("stdin: remoteScript");
    expect(text).not.toMatch(/git -C/);
    expect(text).not.toMatch(/\bgit\s+fetch\b/);
    expect(text).not.toContain("/opt/[REDACTED]-repo");
  });
});

describe("runGit", () => {
  it("returns a non-zero status when git cannot run in that directory", () => {
    const ran = runGit("/nonexistent/aiflow-render-redeploy-root")(["rev-parse", "HEAD"]);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr.length).toBeGreaterThan(0);
  });

  it("can extract the archived tree with tar, the same way the box will", () => {
    const source = resolveAiflowRenderSource("HEAD", runGit(aiflowRenderRepoRoot()));
    const extracted = spawnSync(
      "tar",
      ["-xO", "-f", "-", "vps/aiflow-render/actions.mjs"],
      {
        input: Buffer.from(source.archiveBase64, "base64"),
        maxBuffer: 16 * 1024 * 1024
      }
    );
    expect(extracted.status).toBe(0);
    expect(extracted.stdout.toString("utf8")).toContain("dismissReferralExchangeAnnouncements");
  });
});
